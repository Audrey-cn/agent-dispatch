import type { GenAIPart, GenAIRequestBody } from "../types.js";
import { executeAnthropic } from "./anthropic.js";
import { executeGoogleNative } from "./google-native.js";
import { executeOpenAI } from "./openai.js";
import { executeOpenAIResponses } from "./openai-responses.js";
import { type AdapterContext, type AdapterResult } from "./shared.js";

/**
 * Multimodal-aware token estimator for non-Google upstreams that lack a native countTokens endpoint.
 * Strips base64 `inlineData.data` before counting text bytes and bills images/PDFs at realistic
 * multimodal token budgets so a single 1MB PNG screenshot isn't miscounted as 333,000 tokens.
 */
export function estimateGenAITokens(body: GenAIRequestBody): number {
  let mediaTokens = 0;

  function stripPart(part: GenAIPart): GenAIPart {
    let next = part;
    if (part.fileData?.mimeType?.toLowerCase().startsWith("image/")) mediaTokens += 1024;
    if (part.inlineData?.data) {
      const mime = (part.inlineData.mimeType || "").toLowerCase();
      if (mime.startsWith("image/")) {
        mediaTokens += 1024;
      } else if (mime === "application/pdf") {
        const decodedBytes = Math.floor((part.inlineData.data.length * 3) / 4);
        mediaTokens += Math.min(16_000, Math.max(1000, Math.ceil((decodedBytes / 100_000) * 1500)));
      } else {
        mediaTokens += 512;
      }
      next = { ...next, inlineData: { mimeType: part.inlineData.mimeType, data: "" } };
    }
    if (next.functionResponse?.parts?.length) {
      next = {
        ...next,
        functionResponse: {
          ...next.functionResponse,
          parts: next.functionResponse.parts.map(stripPart),
        },
      };
    }
    return next;
  }

  const { generationConfig: _config, ...rest } = body;
  const stripped: Record<string, unknown> = {
    ...rest,
    ...(rest.contents ? { contents: rest.contents.map(c => ({ ...c, parts: (c.parts ?? []).map(stripPart) })) } : {}),
    ...(rest.systemInstruction?.parts ? { systemInstruction: { parts: rest.systemInstruction.parts.map(stripPart) } } : {}),
    ...(rest.system_instruction?.parts ? { system_instruction: { parts: rest.system_instruction.parts.map(stripPart) } } : {}),
  };
  return Math.ceil(Buffer.byteLength(JSON.stringify(stripped)) / 4) + mediaTokens;
}

export function executeAdapter(ctx: AdapterContext): Promise<AdapterResult> {
  if (ctx.countTokens && ctx.upstream.protocol !== "google-native") {
    return Promise.resolve({ response: { totalTokens: estimateGenAITokens(ctx.body) } });
  }
  switch (ctx.upstream.protocol) {
    case "openai": return executeOpenAI(ctx);
    case "openai-responses": return executeOpenAIResponses(ctx);
    case "anthropic": return executeAnthropic(ctx);
    case "google-native": return executeGoogleNative(ctx);
  }
}

export { buildOpenAIRequest, executeOpenAI } from "./openai.js";
export { buildOpenAIResponsesRequest, executeOpenAIResponses } from "./openai-responses.js";
export { buildAnthropicRequest, executeAnthropic } from "./anthropic.js";
export { executeGoogleNative } from "./google-native.js";
export { detectSystemProxy, dispatchFetch, probeNetworkAdvice, type NetworkAdvice } from "./transport.js";
export { UpstreamError, UpstreamImageRejection } from "./shared.js";
export type { AdapterContext, AdapterOptions, AdapterResult } from "./shared.js";
