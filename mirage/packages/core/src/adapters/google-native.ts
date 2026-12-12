import { guarded } from "./guarded.js";
import { parseModelEffort } from "../sanitizer/index.js";
import type { GenAIStreamFrame } from "../types.js";
import {
  type AdapterContext, type AdapterResult, UpstreamError,
  events, createSseWriter, maxTokens, post, readJson, requireOk,
} from "./shared.js";

export const executeGoogleNative = guarded(requestUpstream);

async function requestUpstream(ctx: AdapterContext): Promise<AdapterResult> {
  const headers = new Headers(ctx.upstream.customHeaders);
  if (/^Bearer\s/i.test(ctx.incomingHeaders?.get("authorization") ?? "") ||
      /^Bearer\s/i.test(headers.get("authorization") ?? "")) {
    ctx.audits.push({ rule: "google_bearer_stripped", detail: "Stripped Authorization Bearer header" });
  }
  headers.delete("authorization");
  headers.set("x-goog-api-key", ctx.upstream.apiKey);
  const url = new URL(ctx.upstream.baseUrl);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new UpstreamError(400, "Invalid upstream URL");
  }
  const base = url.pathname.replace(/\/+$/, "").replace(/\/models(?:\/.*)?$/, "");
  const model = parseModelEffort(ctx.model).slotId.replace(/^models\//, "");
  const operation = ctx.countTokens ? "countTokens" : ctx.isStream ? "streamGenerateContent" : "generateContent";
  url.pathname = (base || "/v1beta") + "/models/" + encodeURIComponent(model) + ":" + operation;
  if (ctx.isStream) url.searchParams.set("alt", "sse");
  else url.searchParams.delete("alt");
  url.searchParams.delete("key");
  const limit = maxTokens(ctx.body, ctx.upstream, ctx.options, ctx.audits);
  const generation = ctx.body.generationConfig;
  const thinking = generation?.thinkingConfig;
  const body = { ...ctx.body };
  if (!ctx.countTokens && limit !== generation?.maxOutputTokens) {
    body.generationConfig = { ...generation, maxOutputTokens: limit };
  }
  if (thinking?.thinkingLevel && thinking.thinkingBudget !== undefined) {
    const { thinkingBudget: _budget, ...thinkingConfig } = thinking;
    body.generationConfig = { ...body.generationConfig, thinkingConfig };
  }
  const response = await post(ctx, url, headers, body);
  await requireOk(response);
  if (!ctx.isStream) {
    const result = await readJson<GenAIStreamFrame & { modelVersion?: string }>(response);
    ctx.onReceipt?.({ model: result.modelVersion, input: result.usageMetadata?.promptTokenCount,
      output: result.usageMetadata?.candidatesTokenCount, cacheRead: result.usageMetadata?.cachedContentTokenCount });
    return { response: result, usage: result.usageMetadata };
  }

  const write = createSseWriter(ctx);
  let usage: AdapterResult["usage"];
  let emitted = false;
  for await (const frame of events<GenAIStreamFrame>(response)) {
    usage = frame.usageMetadata ?? usage;
    await write(frame);
    emitted = true;
  }
  if (!emitted) throw new UpstreamError(502, "Upstream sent no SSE frames");
  return { usage };
}
