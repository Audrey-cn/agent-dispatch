import { originalSearch } from "./search-tools.js";
import { replayAssistantMedia } from "../media.js";
import { guarded } from "./guarded.js";
import { normalizeImageMime, responsesImageData } from "./image-mime.js";
import { isPublicHttpUrl } from "../capabilities/url-context.js";
import { isPlainObjectSchema, mapEffortToOpenAI, resolveModelQuirkProfile, resolveThinkingEffort, resolveToolParametersSchema, sanitizeSchema } from "../sanitizer/index.js";
import type { GenAIInlineData, GenAIPart, GenAIRequestBody, SanitizerAuditEvent, UpstreamProfile } from "../types.js";
import {
  type AdapterContext, type AdapterOptions, type AdapterResult, UpstreamError,
  createSseWriter, endpoint, events, finishReason, frame, historyToolIds, imagePlaceholder,
  maxTokens, parseArguments, post, readJson, requireOk, systemText, tokenUsage,
} from "./shared.js";

type ContentPart =
  | { type: "input_text" | "output_text"; text: string }
  | { type: "input_image"; image_url: string; detail: "auto" }
  | { type: "input_file"; file_url: string }
  | { type: "input_file"; file_data: string; filename: string };

type InputItem =
  | { type: "message"; role: "user" | "assistant"; content: ContentPart[] }
  | { type: "function_call"; call_id: string; name: string; arguments: string }
  | { type: "function_call_output"; call_id: string; output: string | ContentPart[] };

export function buildOpenAIResponsesRequest(
  model: string, body: GenAIRequestBody, isStream: boolean, upstream: UpstreamProfile,
  opts: AdapterOptions, audits: SanitizerAuditEvent[],
): Record<string, unknown> {
  const flags = upstream.sanitizer;
  const input: InputItem[] = [];
  const ids = historyToolIds(audits, true);

  function image({ mimeType, data }: GenAIInlineData): ContentPart {
    if (!mimeType.toLowerCase().startsWith("image/")) {
      const extension = mimeType === "application/pdf" ? "pdf" : mimeType === "text/plain" ? "txt" : undefined;
      if (!extension) throw new UpstreamError(400, "Unsupported Responses inline file attachment MIME type");
      return { type: "input_file", file_data: "data:" + mimeType + ";base64," + data, filename: "attachment." + extension };
    }
    const actualMime = normalizeImageMime(mimeType, data);
    return flags.downgradeImagesToText
      ? { type: "input_text", text: imagePlaceholder(actualMime, audits) }
      : { type: "input_image", image_url: "data:" + actualMime + ";base64," + data, detail: "auto" };
  }

  function fileRef({ mimeType, fileUri }: NonNullable<GenAIPart["fileData"]>): ContentPart {
    const lower = (mimeType ?? "").toLowerCase();
    const isImage = lower.startsWith("image/");
    if (isImage && flags.downgradeImagesToText) return { type: "input_text", text: imagePlaceholder(lower, audits) };
    if (!isPublicHttpUrl(fileUri)) {
      throw new UpstreamError(400, "Attachment URL must be a public HTTP or HTTPS URL without credentials");
    }
    if (isImage) return { type: "input_image", image_url: fileUri, detail: "auto" };
    if (lower === "application/pdf") return { type: "input_file", file_url: fileUri };
    throw new UpstreamError(400, "Responses file URL attachments require an image or PDF MIME type");
  }

  const deferredUserMessages: InputItem[] = [];
  let collectingResults = false;
  for (const turn of replayAssistantMedia(body.contents ?? [], audits)) {
    if (turn.role === "system") continue;
    const assistant = turn.role === "model";
    const role = assistant ? "assistant" : "user";
    if (assistant) {
      input.push(...deferredUserMessages.splice(0));
      collectingResults = false;
    }
    let content: ContentPart[] = [];
    function flushMessage(): void {
      if (!content.length) return;
      const messages = !assistant && collectingResults ? deferredUserMessages : input;
      messages.push({ type: "message", role, content });
      content = [];
    }

    for (const part of turn.parts) {
      if (!assistant && part.functionResponse) {
        const { id, name, response, parts: attachments } = part.functionResponse;
        const callId = ids.resolve(name, id);
        const output = typeof response === "string" ? response : JSON.stringify(response ?? null);
        const extraParts = (attachments ?? []).flatMap((attachment): ContentPart[] => [
          ...(attachment.text !== undefined ? [{ type: "input_text" as const, text: attachment.text }] : []),
          ...(attachment.inlineData ? [image(attachment.inlineData)] : []),
          ...(attachment.fileData ? [fileRef(attachment.fileData)] : []),
        ]);
        if (callId) {
          if (extraParts.length && output) extraParts.unshift({ type: "input_text", text: output });
          input.push({ type: "function_call_output", call_id: callId, output: extraParts.length ? extraParts : output });
        } else {
          content.push(
            { type: "input_text", text: "Tool result (" + name + "): " + output }, ...extraParts,
          );
        }
      }
      if (part.text !== undefined && !part.thought) {
        content.push({ type: assistant ? "output_text" : "input_text", text: part.text });
      }
      const attachment = part.inlineData ? image(part.inlineData) : part.fileData ? fileRef(part.fileData) : undefined;
      if (attachment) content.push(attachment);
      if (assistant && part.functionCall) {
        flushMessage();
        const { id, name, args } = part.functionCall;
        input.push({ type: "function_call", call_id: ids.register(name, id), name, arguments: JSON.stringify(args ?? {}) });
        collectingResults = true;
      }
    }
    flushMessage();
  }
  input.push(...deferredUserMessages);

  // Self-heal orphan function_call items missing a corresponding function_call_output
  const answeredCalls = new Set<string>();
  for (const item of input) {
    if (item.type === "function_call_output" && item.call_id) answeredCalls.add(item.call_id);
  }
  let healedOrphans = 0;
  for (let i = 0; i < input.length; i++) {
    if (input[i]?.type !== "function_call") continue;
    const runIds: string[] = [];
    let j = i;
    while (j < input.length) {
      const cur = input[j];
      if (!cur || cur.type !== "function_call") break;
      if (cur.call_id && !answeredCalls.has(cur.call_id)) runIds.push(cur.call_id);
      j++;
    }
    if (runIds.length) {
      const synthetic: InputItem[] = runIds.map(call_id => ({
        type: "function_call_output" as const,
        call_id,
        output: "[Tool result missing from history; execution status unknown]",
      }));
      input.splice(j, 0, ...synthetic);
      for (const cid of runIds) answeredCalls.add(cid);
      healedOrphans += runIds.length;
      i = j + synthetic.length - 1;
    } else {
      i = j - 1;
    }
  }
  if (healedOrphans > 0) {
    audits.push({
      rule: "role_normalized",
      detail: `Synthesized ${healedOrphans} placeholder function_call_output(s) for interrupted call(s)`,
      count: healedOrphans,
    });
  }

  const request: Record<string, unknown> = { model, input, stream: isStream };
  const instructions = systemText(body);
  if (instructions) request.instructions = instructions;
  let tools = (body.tools ?? []).flatMap(tool => tool.functionDeclarations ?? []).map(declaration => ({
    type: "function",
    name: declaration.name,
    ...(declaration.description !== undefined ? { description: declaration.description } : {}),
    parameters: resolveToolParametersSchema(declaration, flags.sanitizeSchema, audits),
    strict: false,
  }));
  const fcConfig = body.toolConfig?.functionCallingConfig;
  const allowedNames = (fcConfig?.allowedFunctionNames ?? []).filter((n): n is string => typeof n === "string" && n.length > 0);
  if (tools.length && allowedNames.length) {
    const allowSet = new Set(allowedNames);
    const narrowed = tools.filter(t => allowSet.has(t.name));
    if (narrowed.length) tools = narrowed;
  }
  if (tools.length) {
    request.tools = tools;
    const mode = fcConfig?.mode?.toUpperCase();
    if (mode === "NONE") {
      request.tool_choice = "none";
      audits.push({ rule: "tool_config_mapped", detail: "Mapped toolConfig NONE -> tool_choice: none" });
    } else if (mode === "ANY") {
      if (allowedNames.length === 1 && tools.some(t => t.name === allowedNames[0])) {
        request.tool_choice = { type: "function", name: allowedNames[0] };
        audits.push({ rule: "tool_config_mapped", detail: `Mapped toolConfig ANY -> forced function ${allowedNames[0]}` });
      } else {
        request.tool_choice = "required";
        audits.push({ rule: "tool_config_mapped", detail: "Mapped toolConfig ANY -> tool_choice: required" });
      }
    } else if (mode === "AUTO") {
      request.tool_choice = "auto";
      audits.push({ rule: "tool_config_mapped", detail: "Mapped toolConfig AUTO -> tool_choice: auto" });
    }
  }
  const search = originalSearch(body, "openai-responses");
  if (search) {
    request.tools = [...tools, search.tool];
    if (search.forced) request.tool_choice = { type: search.tool.type };
    else if (fcConfig?.mode === "ANY") request.tool_choice = "required";
  }
  const profile = resolveModelQuirkProfile(model, upstream.baseUrl);
  const omitSet = new Set<string>([...(flags.omitParams ?? []), ...profile.omitParams]);
  const limit = maxTokens(body, upstream, opts, audits);
  if (limit !== undefined) request.max_output_tokens = limit;
  const { effort } = resolveThinkingEffort(opts.effort, body);
  if (effort && !opts.disableThinking) {
    const mapped = mapEffortToOpenAI(effort);
    request.reasoning = { effort: mapped };
    audits.push({ rule: "thinking_effort_mapped", detail: "Mapped OpenAI Responses effort to " + mapped });
  }
  const gen = body.generationConfig;
  if (gen?.temperature !== undefined && !omitSet.has("temperature")) request.temperature = gen.temperature;
  if (gen?.topP !== undefined && !omitSet.has("top_p")) request.top_p = gen.topP;
  if (gen?.responseMimeType?.toLowerCase() === "application/json" || gen?.responseSchema) {
    if (gen.responseSchema) {
      const cleanSchema = flags.sanitizeSchema ? sanitizeSchema(gen.responseSchema, audits) : gen.responseSchema;
      if (isPlainObjectSchema(cleanSchema)) {
        request.text = { format: { type: "json_schema", name: "dispatch_response", schema: cleanSchema } };
        audits.push({ rule: "structured_output_mapped", detail: "Mapped responseSchema -> OpenAI Responses text.format: json_schema" });
      } else {
        request.text = { format: { type: "json_object" } };
        audits.push({ rule: "structured_output_mapped", detail: "Mapped responseMimeType -> OpenAI Responses text.format: json_object" });
      }
    } else {
      request.text = { format: { type: "json_object" } };
      audits.push({ rule: "structured_output_mapped", detail: "Mapped responseMimeType -> OpenAI Responses text.format: json_object" });
    }
  }
  return request;
}

interface OutputItem {
  type: string;
  id?: string;
  status?: string;
  call_id?: string;
  name?: string;
  arguments?: string;
  result?: string | null;
  output_format?: string;
  content?: Array<{ type?: string; text?: string; refusal?: string }>;
  summary?: Array<{ text?: string }>;
}

interface ResponsesResult {
  output?: OutputItem[];
  status?: string;
  incomplete_details?: { reason?: string } | null;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
    input_tokens_details?: { cached_tokens?: number };
    output_tokens_details?: { reasoning_tokens?: number };
  } | null;
}

interface ResponsesEvent {
  type: string;
  delta?: string;
  arguments?: string;
  output_index?: number;
  item_id?: string;
  item?: OutputItem;
  response?: ResponsesResult;
}

function toolPart(item: OutputItem, ctx: AdapterContext): GenAIPart | undefined {
  if (item.type !== "function_call" || !item.name) return undefined;
  return { functionCall: {
    id: item.call_id ?? item.id, name: item.name, args: parseArguments(item.arguments ?? "", ctx, item.name),
  } };
}

function outputParts(item: OutputItem, ctx: AdapterContext): GenAIPart[] {
  if (item.type === "message") {
    return (item.content ?? []).flatMap(({ text }) => typeof text === "string" ? [{ text }] : []);
  }
  if (item.type === "reasoning") {
    return (item.summary ?? []).flatMap(({ text }) => typeof text === "string" ? [{ text, thought: true }] : []);
  }
  if (item.type === "image_generation_call" && (item.status === undefined || item.status === "completed")) {
    const inlineData = responsesImageData(item.result, item.output_format);
    return inlineData ? [{ inlineData }] : [];
  }
  const part = toolPart(item, ctx);
  return part ? [part] : [];
}

function usageOf(value: ResponsesResult["usage"]) {
  if (!value) return undefined;
  return tokenUsage(
    value.input_tokens,
    value.output_tokens,
    value.total_tokens,
    value.input_tokens_details?.cached_tokens,
    value.output_tokens_details?.reasoning_tokens,
  );
}

export const executeOpenAIResponses = guarded(requestUpstream);

async function requestUpstream(ctx: AdapterContext): Promise<AdapterResult> {
  const request = buildOpenAIResponsesRequest(ctx.model, ctx.body, ctx.isStream, ctx.upstream, ctx.options, ctx.audits);
  const headers = new Headers(ctx.upstream.customHeaders);
  headers.set("authorization", "Bearer " + ctx.upstream.apiKey);
  const response = await post(ctx, endpoint(ctx.upstream.baseUrl, "/responses", "v1", true), headers, request);
  await requireOk(response);

  if (!ctx.isStream) {
    const result = await readJson<ResponsesResult>(response);
    const usage = usageOf(result.usage);
    if (usage) ctx.onUsage?.(usage);
    if (Array.isArray(result.output) && result.output.some(item => item.type === "function_call" &&
        (result.incomplete_details || (result.status && result.status !== "completed") || (item.status && item.status !== "completed")))) {
      ctx.audits.push({ rule: "tool_arguments_missing", detail: "Blocked a tool in an unfinished Responses result" });
      throw new UpstreamError(502, "Upstream sent a truncated Responses tool call");
    }
    if (!Array.isArray(result.output) || (result.status === "failed" && !ctx.options.requireCompleteText)) {
      throw new UpstreamError(502, "Upstream returned an invalid Responses result");
    }
    let finish = result.status === "incomplete" ? finishReason(result.incomplete_details?.reason ?? "") : "STOP";
    if (ctx.options.requireCompleteText) {
      if (result.output.some(item => item.type === "message" && item.content?.some(block => block.type === "refusal" || block.refusal))) {
        finish = "SAFETY";
      } else if (finish === "STOP" && (result.status !== "completed" || result.incomplete_details ||
        result.output.some(item => item.status !== undefined && item.status !== "completed"))) {
        finish = "OTHER";
      }
    }
    return { response: frame(result.output.flatMap(item => outputParts(item, ctx)), finish, usage), usage };
  }

  const write = createSseWriter(ctx);
  // output_item.done confirms one item, not the entire response. In particular,
  // an incomplete or failed response must never release its earlier tools.
  const calls = new Map<number | string, { item: OutputItem; done: boolean }>();
  const ids = new Map<string, number | string>();
  function callKey(index?: number, id?: string, callId?: string) {
    return (id ? ids.get(id) : undefined) ?? (callId ? ids.get(callId) : undefined) ?? index ?? id ?? callId;
  }
  function trackCall(key: number | string | undefined, item: OutputItem, done: boolean) {
    if (key === undefined) throw new UpstreamError(502, "Upstream sent an unidentified tool call");
    const prior = calls.get(key)?.item;
    if (prior?.call_id && item.call_id && prior.call_id !== item.call_id) {
      throw new UpstreamError(502, "Upstream changed a tool call identifier");
    }
    if (item.id) ids.set(item.id, key);
    if (item.call_id) ids.set(item.call_id, key);
    calls.set(key, { done, item: { ...prior, ...item, status: item.status, arguments: item.arguments || prior?.arguments } });
  }
  for await (const event of events<ResponsesEvent>(response)) {
    const key = callKey(event.output_index, event.item_id ?? event.item?.id, event.item?.call_id);
    const usage = usageOf(event.response?.usage);
    if (usage) ctx.onUsage?.(usage);
    switch (event.type) {
      case "response.output_text.delta":
        if (event.delta) await write(frame([{ text: event.delta }]));
        break;
      case "response.reasoning_summary_text.delta":
      case "response.reasoning_text.delta":
        if (event.delta) await write(frame([{ text: event.delta, thought: true }]));
        break;
      case "response.output_item.added":
        if (event.item?.type === "function_call") trackCall(key, event.item, false);
        break;
      case "response.function_call_arguments.delta": {
        const call = key === undefined ? undefined : calls.get(key);
        if (call && !call.done && typeof event.delta === "string" && event.delta) {
          call.item.arguments = (call.item.arguments ?? "") + event.delta;
          ctx.onStreamProgress?.();
        }
        break;
      }
      case "response.function_call_arguments.done": {
        const call = key === undefined ? undefined : calls.get(key);
        if (call && !call.done && event.arguments) call.item.arguments = event.arguments;
        break;
      }
      case "response.output_item.done": {
        const pending = key === undefined ? undefined : calls.get(key);
        const item = event.item ?? pending?.item;
        if (item?.type === "image_generation_call") {
          const parts = outputParts(item, ctx);
          if (parts.length) await write(frame(parts));
          break;
        }
        if (item?.type === "function_call") trackCall(key, item, true);
        break;
      }
      case "response.completed":
      case "response.incomplete": {
        const finish = event.type === "response.completed" ? "STOP" : finishReason(event.response?.incomplete_details?.reason ?? "");
        const parts: GenAIPart[] = [];
        // Some providers send only a final snapshot. Reconcile by ID as well
        // as index so an already completed call cannot be dispatched twice.
        event.response?.output?.forEach((item, index) => {
          if (item.type === "function_call") trackCall(callKey(index, item.id, item.call_id), item, true);
        });
        if (event.type === "response.completed" && (event.response?.incomplete_details ||
            (event.response?.status && event.response.status !== "completed"))) {
          throw new UpstreamError(502, "Upstream Responses stream ended before completion");
        }
        for (const { item, done } of calls.values()) {
          if (!done || event.type !== "response.completed" || (item.status && item.status !== "completed")) {
            ctx.audits.push({ rule: "tool_arguments_missing", detail: "Blocked an unfinished Responses tool call" });
            throw new UpstreamError(502, "Upstream sent an unfinished tool call");
          }
          const part = toolPart(item, ctx);
          if (!part) throw new UpstreamError(502, "Upstream sent an incomplete tool call");
          parts.push(part);
        }
        await write(frame(parts, finish, usage));
        return { usage };
      }
      case "response.failed":
      case "error":
        throw new UpstreamError(502, "Upstream Responses stream failed");
    }
  }
  throw new UpstreamError(502, "Upstream Responses stream ended before completion");
}
