import { executeGoogleNative } from "../adapters/google-native.js";
import { endpoint, formatUpstreamHttpError, tokenUsage, UpstreamError } from "../adapters/shared.js";
import { dispatchFetch } from "../adapters/transport.js";
import type {
  GenAIRequestBody, GenAIStreamFrame, SanitizerAuditEvent, UpstreamProfile,
} from "../types.js";
import {
  type CapabilitySidecarsConfig, configuredImageModel, defaultImageModelForUpstream, isKnownOpenAIImageHost,
} from "./sidecars-store.js";
import { fetchPublicBinary } from "./url-context.js";

const IMAGE_MODEL_PATTERN = /(?:^|[-/])(?:imagen|image-gen|dall-e|gpt-image|flux|cogview|seedream)|-image(?:$|[-@])/i;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_PAYLOAD_BYTES = 32 * 1024 * 1024;
const MAX_ERROR_BYTES = 8 * 1024;

async function readLimited(res: Response, maxBytes: number, truncate = false): Promise<Buffer> {
  const declared = Number(res.headers.get("content-length"));
  if (!truncate && Number.isFinite(declared) && declared > maxBytes) {
    throw new UpstreamError(502, "Image sidecar response too large");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  const reader = res.body?.getReader();
  if (!reader) return Buffer.concat(chunks);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      const remaining = maxBytes - size;
      if (value.byteLength > remaining) {
        if (remaining > 0) chunks.push(Buffer.from(value.subarray(0, remaining)));
        if (!truncate) {
          await reader.cancel().catch(() => {});
          throw new UpstreamError(502, "Image sidecar response too large");
        }
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(Buffer.from(value));
      size += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

export function isImageGenerationRequest(modelId: string, body: GenAIRequestBody): boolean {
  const modalities = body.generationConfig?.responseModalities ?? [];
  if (modalities.some(m => typeof m === "string" && m.toUpperCase() === "IMAGE")) {
    return true;
  }
  return IMAGE_MODEL_PATTERN.test(modelId);
}

export function resolveImageSidecarTarget(
  config: CapabilitySidecarsConfig,
  upstreams: UpstreamProfile[],
  requestedModel: string,
): { upstream: UpstreamProfile; model: string } | undefined {
  if (config.image.mode === "off") return undefined;
  const enabled = upstreams.filter(u => u.enabled && Boolean(u.apiKey));
  let upstream: UpstreamProfile | undefined;

  if (config.image.mode === "custom" && config.image.upstreamId) {
    upstream = enabled.find(u => u.id === config.image.upstreamId);
  } else if (config.image.mode === "auto") {
    upstream =
      enabled.find(u => u.protocol === "google-native") ??
      enabled.find(u => u.protocol === "openai" && isKnownOpenAIImageHost(u.baseUrl));
  }
  if (!upstream) return undefined;

  const model = configuredImageModel(upstream, config.image.model, config.image.mode)
    || (upstream.protocol === "google-native" && /^(?:models\/)?(?:gemini-[\w.-]+-image(?:$|[-@])|imagen(?:$|[-.]))/i.test(requestedModel)
      ? requestedModel
      : defaultImageModelForUpstream(upstream));
  return { upstream, model };
}

function extractImagePrompt(body: GenAIRequestBody): string {
  const turns = body.contents ?? [];
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    if (!turn || turn.role === "model" || turn.role === "system") continue;
    const text = turn.parts
      .filter(p => !p.thought && typeof p.text === "string" && p.text.trim())
      .map(p => p.text!.trim())
      .join("\n")
      .trim();
    if (text) return text;
  }
  return "Generate an image";
}

export function buildImageSoftDegradationFrame(modelId: string): GenAIStreamFrame {
  const message =
    `[Dispatch 能力提示] 当前未配置可用的图片生成通道，已安全拦截针对 "${modelId}" 的生图请求（避免向纯文本模型发送无效生图参数导致报错）。\n\n` +
    `你可以任选一种方式启用生图：\n` +
    `1. 在 Dispatch「扩展能力 → 图片生成」中绑定一个支持生图的供应商和模型。\n` +
    `2. 或在当前会话中改用已安装的独立生图工具 / Skill（如 RunComfy 等）。`;
  return {
    candidates: [{
      index: 0,
      content: { role: "model", parts: [{ text: message }] },
      finishReason: "STOP",
    }],
  };
}

export async function executeImageSidecar(options: {
  requestedModel: string;
  body: GenAIRequestBody;
  config: CapabilitySidecarsConfig;
  upstreams: UpstreamProfile[];
  signal: AbortSignal;
  audits: SanitizerAuditEvent[];
}): Promise<{ frame: GenAIStreamFrame; upstream?: UpstreamProfile; model: string; softDegraded: boolean }> {
  const target = resolveImageSidecarTarget(options.config, options.upstreams, options.requestedModel);
  if (!target) {
    options.audits.push({
      rule: "image_sidecar_unconfigured",
      detail: `Intercepted image generation request for "${options.requestedModel}" with graceful soft degradation (no image upstream configured)`,
    });
    return {
      frame: buildImageSoftDegradationFrame(options.requestedModel),
      model: options.requestedModel,
      softDegraded: true,
    };
  }

  options.audits.push({
    rule: "image_sidecar_routed",
    detail: `Routed image generation to ${target.upstream.name} (${target.model})`,
  });

  if (target.upstream.protocol === "google-native") {
    const res = await executeGoogleNative({
      upstream: target.upstream, billingRole: "image",
      model: target.model,
      body: options.body,
      options: {},
      signal: options.signal,
      isStream: false,
      audits: options.audits,
      onFirstChunk() {},
      async writeSse() {},
    });
    return {
      frame: (res.response as GenAIStreamFrame) ?? buildImageSoftDegradationFrame(options.requestedModel),
      upstream: target.upstream,
      model: target.model,
      softDegraded: false,
    };
  }

  // OpenAI-compatible /images/generations endpoint (OpenAI, SiliconFlow, Volcengine, Zhipu, Together)
  const prompt = extractImagePrompt(options.body);
  const url = endpoint(target.upstream.baseUrl, "/images/generations", "v1");
  const headers = new Headers(target.upstream.customHeaders);
  headers.set("content-type", "application/json");
  headers.set("authorization", "Bearer " + target.upstream.apiKey);

  const res = await dispatchFetch(
    url,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: target.model,
        prompt,
        n: 1,
        response_format: "b64_json",
      }),
      signal: AbortSignal.any([options.signal, AbortSignal.timeout(60_000)]),
    },
    target.upstream.networkMode ?? "auto",
  );
  if (!res.ok) {
    let errText = "";
    try {
      errText = (await readLimited(res, MAX_ERROR_BYTES, true)).toString("utf8");
    } catch (error) {
      if (options.signal.aborted) throw error;
    }
    throw new UpstreamError(res.status, formatUpstreamHttpError(res.status, errText));
  }
  let payload: {
    data?: Array<{ b64_json?: string; url?: string; revised_prompt?: string }>;
    usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number };
  };
  try {
    payload = JSON.parse((await readLimited(res, MAX_PAYLOAD_BYTES)).toString("utf8")) as typeof payload;
  } catch (error) {
    if (error instanceof UpstreamError) throw error;
    throw new UpstreamError(502, "Image sidecar returned invalid JSON");
  }
  const first = payload.data?.[0];
  let b64 = first?.b64_json;
  let mimeType = "image/png";

  if (!b64 && first?.url) {
    let image: { data: Buffer; contentType: string };
    try {
      image = await fetchPublicBinary(first.url, options.signal, {
        maxBytes: MAX_IMAGE_BYTES, maxRedirects: 4, timeoutMs: 30_000, accept: "image/*",
      });
    } catch (error) {
      if (options.signal.aborted) throw error;
      throw new UpstreamError(502, "Image sidecar image URL is not allowed or failed validation");
    }
    if (image.contentType && !image.contentType.startsWith("image/")) {
      throw new UpstreamError(502, "Image sidecar returned non-image content");
    }
    mimeType = image.contentType || "image/png";
    b64 = image.data.toString("base64");
  }

  if (!b64) {
    throw new UpstreamError(502, "Image sidecar returned no image data");
  }

  const parts: NonNullable<GenAIStreamFrame["candidates"]>[number]["content"] = {
    role: "model",
    parts: [
      ...(first?.revised_prompt ? [{ text: first.revised_prompt }] : []),
      { inlineData: { mimeType, data: b64 } },
    ],
  };

  // Many image services charge by image. Do not manufacture token counts
  // if the upstream omitted either side of the usage receipt.
  const { input_tokens: input, output_tokens: output, total_tokens: total } = payload.usage ?? {};
  const usageMetadata = typeof input === "number" && typeof output === "number" &&
    [input, output, total ?? input + output].every(n => Number.isSafeInteger(n) && n >= 0) &&
    input + output > 0 && (total === undefined || total >= input + output)
    ? tokenUsage(input, output, total) : undefined;
  return {
    frame: {
      usageMetadata,
      candidates: [{ index: 0, content: parts, finishReason: "STOP" }],
    },
    upstream: target.upstream,
    model: target.model,
    softDegraded: false,
  };
}
