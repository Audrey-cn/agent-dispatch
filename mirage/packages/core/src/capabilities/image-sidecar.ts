import { executeGoogleNative } from "../adapters/google-native.js";
import { endpoint, UpstreamError } from "../adapters/shared.js";
import { mirageFetch } from "../adapters/transport.js";
import type {
  GenAIRequestBody, GenAIStreamFrame, SanitizerAuditEvent, UpstreamProfile,
} from "../types.js";
import {
  type CapabilitySidecarsConfig, defaultImageModelForUpstream, isKnownOpenAIImageHost,
} from "./sidecars-store.js";

const IMAGE_MODEL_PATTERN = /(?:^|[-/])(?:imagen|image-gen|dall-e|gpt-image|flux|cogview|seedream)|-image(?:$|[-@])/i;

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

  const model = config.image.model
    || (upstream.protocol === "google-native" && IMAGE_MODEL_PATTERN.test(requestedModel)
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
    `[Mirage 能力提示] 当前未配置可用的图片生成通道，已安全拦截针对 "${modelId}" 的生图请求（避免向纯文本模型发送无效生图参数导致报错）。\n\n` +
    `你可以任选一种方式启用生图：\n` +
    `1. 在 Mirage 控制面板「能力增强」中绑定一个支持生图的上游（支持 Gemini Image、OpenAI gpt-image-1，或硅基流动免费 FLUX.1-schnell / 火山 Seedream / 智谱 CogView）；\n` +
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
      upstream: target.upstream,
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

  const res = await mirageFetch(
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
    const errText = await res.text().catch(() => "");
    throw new UpstreamError(res.status, `Image sidecar HTTP ${res.status}: ${errText.slice(0, 160)}`);
  }
  const payload = await res.json() as {
    data?: Array<{ b64_json?: string; url?: string; revised_prompt?: string }>;
  };
  const first = payload.data?.[0];
  let b64 = first?.b64_json;
  let mimeType = "image/png";

  if (!b64 && first?.url) {
    const imgRes = await mirageFetch(first.url, {
      method: "GET",
      signal: AbortSignal.any([options.signal, AbortSignal.timeout(30_000)]),
    }, target.upstream.networkMode ?? "auto");
    if (imgRes.ok) {
      mimeType = imgRes.headers.get("content-type")?.split(";")[0]?.trim() || "image/png";
      b64 = Buffer.from(await imgRes.arrayBuffer()).toString("base64");
    }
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

  return {
    frame: {
      candidates: [{ index: 0, content: parts, finishReason: "STOP" }],
    },
    upstream: target.upstream,
    model: target.model,
    softDegraded: false,
  };
}
