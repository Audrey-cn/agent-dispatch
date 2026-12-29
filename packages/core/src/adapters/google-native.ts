import { isDeepStrictEqual } from "node:util";
import { mapImages } from "../media.js";
import { guarded } from "./guarded.js";
import { isPublicHttpUrl } from "../capabilities/url-context.js";
import { sanitizeGoogleNativeSchema } from "../sanitizer/schema.js";
import { isPlainObjectSchema } from "../sanitizer/index.js";
import { lookupModelDefaults } from "../router/model-defaults.js";
import { parseModelEffort } from "../sanitizer/index.js";
import type { GenAIFunctionResponse, GenAIPart, GenAIStreamFrame } from "../types.js";
import { imageUrlMime, normalizeImageMime, UNKNOWN_IMAGE_MIME } from "./image-mime.js";
import {
  type AdapterContext, type AdapterResult, UpstreamError,
  events, createSseWriter, imagePlaceholder, maxTokens, post, readJson, requireOk,
} from "./shared.js";

export const executeGoogleNative = guarded(requestUpstream);

type NamedMedia = { displayName?: unknown };

function mediaName(value: NamedMedia): { displayName?: string } {
  return typeof value.displayName === "string" ? { displayName: value.displayName } : {};
}

// Pruning and vision relay can leave text in the shared attachment list. Gemini's
// FunctionResponsePart only accepts media. Keep the text scoped to its tool call.
function nativeToolResult(part: GenAIPart & { function_response?: GenAIFunctionResponse }, ctx: AdapterContext): GenAIPart {
  const field = part.functionResponse ? "functionResponse" : "function_response";
  const tool = part[field];
  if (!tool || (tool.parts !== undefined && !Array.isArray(tool.parts))) return part;
  const { parts, response, ...call } = tool;
  let result = response !== null && typeof response === "object" && !Array.isArray(response)
    ? response : { output: response };
  const text: string[] = [];
  const media: GenAIPart[] = [];
  for (const attachment of parts ?? []) {
    if (!attachment || typeof attachment !== "object") throw new UpstreamError(400, "Invalid Google tool attachment");
    const { text: label, inlineData, fileData } = nativeMedia(attachment, ctx);
    if (typeof label === "string") text.push(label);
    if (inlineData) media.push({ inlineData: { mimeType: inlineData.mimeType, data: inlineData.data, ...mediaName(inlineData as NamedMedia) } });
    else if (fileData) media.push({ fileData: { mimeType: fileData.mimeType, fileUri: fileData.fileUri, ...mediaName(fileData as NamedMedia) } });
    else if (label === undefined) throw new UpstreamError(400, "Unsupported Google tool attachment");
  }
  if (text.length) {
    ctx.audits.push({rule:"google_tool_attachment_text", detail:"Moved attachment text into the matching tool response", count:text.length});
    let key = "attachmentText";
    for (let i = 2; Object.hasOwn(result, key); i++) key = "attachmentText" + i;
    result = { ...result, [key]: text.join("\n") };
  }
  return {
    ...part,
    [field]: { ...call, response: result, ...(media.length ? { parts: media } : {}) },
  };
}

function nativeMedia(part: GenAIPart & {
  inline_data?: { mime_type: string; data: string; display_name?: string };
  file_data?: { mime_type?: string; file_uri: string; display_name?: string };
}, ctx: AdapterContext): GenAIPart {
  const { inline_data, file_data, ...rest } = part;
  const inlineData = rest.inlineData ?? (inline_data && { mimeType: inline_data.mime_type, data: inline_data.data,
    ...mediaName({ displayName: inline_data.display_name }) });
  const fileData = rest.fileData ?? (file_data && { mimeType: file_data.mime_type, fileUri: file_data.file_uri,
    ...mediaName({ displayName: file_data.display_name }) });
  delete rest.inlineData;
  delete rest.fileData;
  const inlineMime = inlineData && normalizeImageMime(inlineData.mimeType, inlineData.data);
  const uri = fileData?.fileUri;
  const fileMime = fileData?.mimeType;
  const downgradeInline = ctx.upstream.sanitizer.downgradeImagesToText && /^image\//i.test(inlineMime ?? "");
  const downgradeFile = ctx.upstream.sanitizer.downgradeImagesToText && /^image\//i.test(fileMime ?? "");
  if (uri !== undefined && !downgradeFile && !isPublicHttpUrl(uri) && !/^gs:\/\/[a-z0-9._-]+\/.+/i.test(uri)) {
    throw new UpstreamError(400, "Google attachment URL must be public HTTP or HTTPS or a Google Cloud Storage URI");
  }
  const concreteFileMime = uri !== undefined && fileMime?.toLowerCase() === UNKNOWN_IMAGE_MIME ? imageUrlMime(uri) : fileMime;
  if (uri !== undefined && !downgradeFile && (!concreteFileMime || concreteFileMime === UNKNOWN_IMAGE_MIME)) {
    throw new UpstreamError(400, "Google fileData requires an explicit MIME type. Supply a URL with a recognized image extension, inline data, or GenAI fileData with mimeType");
  }
  if (downgradeInline || downgradeFile) {
    rest.text = [
      rest.text,
      ...(downgradeInline ? [imagePlaceholder(inlineMime!, ctx.audits)] : []),
      ...(downgradeFile ? [imagePlaceholder(fileMime!, ctx.audits)] : []),
    ].filter(value => value !== undefined).join("\n");
  }
  return {
    ...rest,
    ...(!downgradeInline && inlineData ? { inlineData: { ...inlineData, mimeType: inlineMime! } } : {}),
    ...(!downgradeFile && fileData ? { fileData: { ...fileData, mimeType: concreteFileMime } } : {}),
  };
}

function nativeStreamPart(part: GenAIPart & { function_call?: GenAIPart["functionCall"] }): GenAIPart {
  const call = part.functionCall ?? part.function_call;
  if (!call) return part;
  if (typeof call.name !== "string" || !call.name.trim() ||
      (call.args !== undefined && (!call.args || typeof call.args !== "object" || Array.isArray(call.args))) ||
      ("willContinue" in call && call.willContinue) || ("will_continue" in call && call.will_continue) ||
      "partialArgs" in call || "partial_args" in call) {
    throw new UpstreamError(502, "Upstream sent an incomplete Google tool call");
  }
  if (!part.function_call) return part;
  const { function_call: _raw, ...rest } = part;
  return { ...rest, functionCall: call };
}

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
  if (body.contents) {
    // Only the first parallel call per step of the current turn requires a signature.
    // Preserve native signatures byte for byte. Imported history may never have had one.
    // https://docs.cloud.google.com/gemini/platform/models/capabilities/thinking/thought-signatures
    const requiresSignature = /^gemini-(?:[3-9]|[1-9]\d+)(?:[.-]|$)/i.test(model);
    const boundary = body.contents.findLastIndex(turn => turn.role === "user" &&
      !turn.parts.some(p => p.functionResponse));
    let unsigned = 0;
    body.contents = body.contents.map((turn,index) => {
      const source = ctx.upstream.sanitizer.downgradeImagesToText
        ? mapImages(turn, p => ({ text: imagePlaceholder(p.inlineData?.mimeType ?? p.fileData?.mimeType ?? "image/*", ctx.audits) }))
        : turn;
      const parts: GenAIPart[] = source.parts.flatMap(part => {
        const normalized = nativeToolResult(nativeMedia(part, ctx), ctx);
        if (normalized.text === undefined || (!normalized.inlineData && !normalized.fileData)) return [normalized];
        const { text, ...attachment } = normalized;
        return [{ text }, attachment];
      });
      if (requiresSignature && index > boundary && turn.role === "model") {
        const first = parts.find(part => part.functionCall);
        if (first && !first.thoughtSignature) {
          // nativeMedia returns a fresh object. Do not modify the shared request or other targets.
          first.thoughtSignature = "skip_thought_signature_validator";
          unsigned++;
        }
      }
      return { ...source, parts };
    });
    if (unsigned) ctx.audits.push({
      rule: "google_unsigned_tool", count: unsigned,
      detail: "Imported tool history has no original signature. Gemini reasoning continuity may be reduced.",
    });
  }
  if (!ctx.countTokens && limit !== generation?.maxOutputTokens) {
    body.generationConfig = { ...generation, maxOutputTokens: limit };
  }
  // An effort suffix may be the only indication of the selected tier. Keep
  // the client request untouched for other targets and never send both knobs.
  const effort = ctx.options.effort;
  if (!ctx.countTokens && !ctx.options.disableThinking && effort &&
      /^gemini-4-(?:neon|hydrogen|carbon|argon)(?:-|$)/i.test(model)) {
    const levels = lookupModelDefaults(model).recommendedEfforts;
    const level = levels.includes(effort) ? effort : levels.at(-1)!;
    const { thinkingBudget: _budget, thinkingMode: _mode, ...rest } = thinking ?? {};
    body.generationConfig = { ...body.generationConfig, thinkingConfig: { ...rest, thinkingLevel: level } };
    ctx.audits.push({ rule: "thinking_effort_mapped", detail: "Mapped Gemini effort to " + level });
  } else if (thinking?.thinkingLevel && thinking.thinkingBudget !== undefined) {
    const { thinkingBudget: _budget, thinkingMode: _mode, ...thinkingConfig } = thinking;
    body.generationConfig = { ...body.generationConfig, thinkingConfig };
  } else if (thinking?.thinkingMode !== undefined) {
    const { thinkingMode: _mode, ...thinkingConfig } = thinking;
    if (Object.keys(thinkingConfig).length) {
      body.generationConfig = { ...body.generationConfig, thinkingConfig };
    } else if (body.generationConfig) {
      const { thinkingConfig: _tc, ...restGen } = body.generationConfig;
      body.generationConfig = restGen;
    }
  }
  if (body.tools?.length) {
    body.tools = body.tools.map(tool => {
      if (!tool.functionDeclarations?.length) return tool;
      return {
        ...tool,
        functionDeclarations: tool.functionDeclarations.map(decl => {
          const record = decl as unknown as Record<string, unknown>;
          const hasParams = record.parameters !== undefined;
          const hasJsonSchema = record.parametersJsonSchema !== undefined;
          if (!hasParams && !hasJsonSchema) return decl;
          const next: Record<string, unknown> = { ...record };
          if (hasParams && !isPlainObjectSchema(next.parameters)) {
            delete next.parameters;
          }
          if (hasJsonSchema && !isPlainObjectSchema(next.parametersJsonSchema)) {
            delete next.parametersJsonSchema;
          }
          // Gemini API rejects declarations that specify both parameters and parametersJsonSchema.
          if (next.parameters !== undefined && next.parametersJsonSchema !== undefined) {
            delete next.parametersJsonSchema;
          }
          if (ctx.upstream.sanitizer.sanitizeSchema) {
            for (const key of ["parameters", "parametersJsonSchema"]) {
              const schema = next[key];
              if (isPlainObjectSchema(schema)) next[key] = sanitizeGoogleNativeSchema(schema, ctx.audits);
            }
          }
          return next as unknown as typeof decl;
        }),
      };
    });
  }
  const response = await post(ctx, url, headers, body);
  await requireOk(response);
  if (!ctx.isStream) {
    const result = await readJson<GenAIStreamFrame>(response);
    if (result.usageMetadata) ctx.onUsage?.(result.usageMetadata);
    for (const candidate of result.candidates ?? []) {
      if (!candidate.content?.parts) continue;
      candidate.content.parts = candidate.content.parts.map(nativeStreamPart);
      if (candidate.finishReason && candidate.finishReason !== "STOP" && candidate.content.parts.some(part => part.functionCall)) {
        ctx.audits.push({ rule: "tool_arguments_missing", detail: "Blocked a tool in an unfinished Google response" });
        throw new UpstreamError(502, "Upstream sent a truncated Google tool call");
      }
    }
    return { response: result, usage: result.usageMetadata };
  }

  const write = createSseWriter(ctx);
  let usage: AdapterResult["usage"];
  let emitted = false;
  // Gemini can send the call and the stop reason in separate frames. Hold
  // the entire signed part for its own candidate, streaming other media as-is.
  const pending = new Map<number, GenAIPart[]>();
  const stopped = new Set<number>();
  for await (const frame of events<GenAIStreamFrame>(response)) {
    usage = frame.usageMetadata ?? usage;
    if (frame.usageMetadata) ctx.onUsage?.(frame.usageMetadata);
    if (frame.error) throw new UpstreamError(502, "Upstream Google stream failed");
    for (const [offset, candidate] of (frame.candidates ?? []).entries()) {
      const index = candidate.index ?? offset;
      const held = pending.get(index) ?? [];
      const parts = (candidate.content?.parts ?? []).map(nativeStreamPart).filter(part => {
        // A final snapshot can repeat a call without an ID. Keep its first
        // signed instance, while leaving distinct parallel calls untouched.
        if (!part.functionCall || part.functionCall.id) return true;
        const earlier = held.find(p => isDeepStrictEqual(p.functionCall, part.functionCall));
        if (!earlier) return true;
        earlier.thoughtSignature ??= part.thoughtSignature;
        return false;
      });
      const tools = parts.filter(p => p.functionCall);
      if (tools.length) {
        if (stopped.has(index)) throw new UpstreamError(502, "Upstream sent a tool call after completion");
        ctx.onStreamProgress?.();
      }
      if (candidate.finishReason) stopped.add(index);
      if (!held.length && !tools.length) continue;
      if (candidate.finishReason === "STOP") {
        candidate.content = { role: "model", ...candidate.content, parts: [...held, ...parts] };
        pending.delete(index);
      } else {
        if (candidate.finishReason) {
          ctx.audits.push({ rule: "tool_arguments_missing", detail: "Blocked a tool in an unfinished Google stream" });
          throw new UpstreamError(502, "Upstream stopped with unfinished Google tool calls");
        }
        held.push(...tools);
        pending.set(index, held);
        if (candidate.content) candidate.content.parts = parts.filter(p => !p.functionCall);
      }
    }
    await write(frame);
    emitted = true;
  }
  if (pending.size) throw new UpstreamError(502, "Upstream Google stream ended before tool completion");
  if (!emitted) throw new UpstreamError(502, "Upstream sent no SSE frames");
  return { usage };
}
