import { guarded } from "./guarded.js";
import { isPublicHttpUrl } from "../capabilities/url-context.js";
import { mapEffortToOpenAI, resolveModelQuirkProfile, resolveThinkingEffort, sanitizeSchema } from "../sanitizer/index.js";
import type { GenAIInlineData, GenAIPart, GenAIRequestBody, SanitizerAuditEvent, UpstreamProfile } from "../types.js";
import {
  type AdapterContext, type AdapterOptions, type AdapterResult, UpstreamError,
  createSseWriter, endpoint, events, finishReason, frame, historyToolIds, imagePlaceholder,
  maxTokens, parseArguments, post, readJson, requireOk, systemText, tokenUsage,
} from "./shared.js";

type ContentPart =
  | { type: "input_text" | "output_text"; text: string }
  | { type: "input_image"; image_url: string; detail: "auto" };

type InputItem =
  | { type: "message"; role: "user" | "assistant"; content: ContentPart[] }
  | { type: "function_call"; call_id: string; name: string; arguments: string }
  | { type: "function_call_output"; call_id: string; output: string };

export function buildOpenAIResponsesRequest(
  model: string, body: GenAIRequestBody, isStream: boolean, upstream: UpstreamProfile,
  opts: AdapterOptions, audits: SanitizerAuditEvent[],
): Record<string, unknown> {
  const flags = upstream.sanitizer;
  const input: InputItem[] = [];
  const ids = historyToolIds(audits, true);

  function image({ mimeType, data }: GenAIInlineData): ContentPart {
    if (!mimeType.toLowerCase().startsWith("image/")) {
      audits.push({ rule: "attachment_downgraded", detail: `Downgraded non-image ${mimeType} attachment for OpenAI Responses` });
      return { type: "input_text", text: `[Mirage: ${mimeType} attachment omitted — unsupported inlineData MIME type]` };
    }
    return flags.downgradeImagesToText
      ? { type: "input_text", text: imagePlaceholder(mimeType, audits) }
      : { type: "input_image", image_url: "data:" + mimeType + ";base64," + data, detail: "auto" };
  }

  function fileRef({ mimeType, fileUri }: NonNullable<GenAIPart["fileData"]>): ContentPart {
    const lower = (mimeType ?? "").toLowerCase();
    if (lower.startsWith("image/") && isPublicHttpUrl(fileUri) && !flags.downgradeImagesToText) {
      return { type: "input_image", image_url: fileUri, detail: "auto" };
    }
    audits.push({ rule: "attachment_downgraded", detail: `Converted external fileData (${mimeType || "unknown"}) to safe text reference` });
    return { type: "input_text", text: `[Mirage: external file reference (${mimeType || "unknown"}) — ${fileUri}]` };
  }

  for (const turn of body.contents ?? []) {
    if (turn.role === "system") continue;
    const assistant = turn.role === "model";
    const role = assistant ? "assistant" : "user";
    let content: ContentPart[] = [];
    function flushMessage(): void {
      if (!content.length) return;
      input.push({ type: "message", role, content });
      content = [];
    }

    for (const part of turn.parts) {
      if (!assistant && part.functionResponse) {
        const { id, name, response, parts: attachments } = part.functionResponse;
        const callId = ids.resolve(name, id) ?? id;
        const output = typeof response === "string" ? response : JSON.stringify(response ?? null);
        if (callId) input.push({ type: "function_call_output", call_id: callId, output });
        else input.push({ type: "message", role: "user", content: [{ type: "input_text", text: "Tool result (" + name + "): " + output }] });
        const images = (attachments ?? []).flatMap(attachment => attachment.inlineData ? [image(attachment.inlineData)] : []);
        if (images.length) input.push({ type: "message", role: "user", content: images });
      }
      if (part.text !== undefined && !part.thought) {
        content.push({ type: assistant ? "output_text" : "input_text", text: part.text });
      }
      if (!assistant && part.inlineData) content.push(image(part.inlineData));
      if (!assistant && part.fileData) content.push(fileRef(part.fileData));
      if (assistant && part.functionCall) {
        flushMessage();
        const { id, name, args } = part.functionCall;
        input.push({ type: "function_call", call_id: ids.register(name, id), name, arguments: JSON.stringify(args ?? {}) });
      }
    }
    flushMessage();
  }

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
        output: "[Tool execution was cancelled by user]",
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
  let tools = (body.tools ?? []).flatMap(tool => tool.functionDeclarations ?? []).map(({ name, description, parameters }) => {
    const schema = parameters ?? { type: "object", properties: {} };
    return { type: "function", name, description, parameters: flags.sanitizeSchema ? sanitizeSchema(schema, audits) : schema, strict: false };
  });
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
      request.text = { format: { type: "json_schema", name: "mirage_response", schema: cleanSchema } };
      audits.push({ rule: "structured_output_mapped", detail: "Mapped responseSchema -> OpenAI Responses text.format: json_schema" });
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
  call_id?: string;
  name?: string;
  arguments?: string;
  content?: Array<{ text?: string }>;
  summary?: Array<{ text?: string }>;
}

interface ResponsesResult {
  model?: string;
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
    ctx.onReceipt?.({ model: result.model, input: result.usage?.input_tokens, output: result.usage?.output_tokens,
      cacheRead: result.usage?.input_tokens_details?.cached_tokens });
    if (!Array.isArray(result.output) || result.status === "failed") {
      throw new UpstreamError(502, "Upstream returned an invalid Responses result");
    }
    const usage = usageOf(result.usage);
    const finish = result.status === "incomplete" ? finishReason(result.incomplete_details?.reason ?? "") : "STOP";
    return { response: frame(result.output.flatMap(item => outputParts(item, ctx)), finish, usage), usage };
  }

  const write = createSseWriter(ctx);
  const calls = new Map<number | string, OutputItem>();
  for await (const event of events<ResponsesEvent>(response)) {
    const key = event.output_index ?? event.item_id ?? event.item?.id;
    switch (event.type) {
      case "response.output_text.delta":
        if (event.delta) await write(frame([{ text: event.delta }]));
        break;
      case "response.reasoning_summary_text.delta":
      case "response.reasoning_text.delta":
        if (event.delta) await write(frame([{ text: event.delta, thought: true }]));
        break;
      case "response.output_item.added":
        if (key !== undefined && event.item?.type === "function_call") calls.set(key, event.item);
        break;
      case "response.function_call_arguments.delta": {
        const call = key === undefined ? undefined : calls.get(key);
        if (call) call.arguments = (call.arguments ?? "") + (event.delta ?? "");
        break;
      }
      case "response.output_item.done": {
        const pending = key === undefined ? undefined : calls.get(key);
        const item = event.item ?? pending;
        if (key !== undefined) calls.delete(key);
        if (item?.type !== "function_call") break;
        const part = toolPart({
          ...pending, ...item,
          arguments: item.arguments || pending?.arguments,
        }, ctx);
        if (part) await write(frame([part]));
        break;
      }
      case "response.completed":
      case "response.incomplete": {
        const usage = usageOf(event.response?.usage);
        const finish = event.type === "response.completed" ? "STOP" : finishReason(event.response?.incomplete_details?.reason ?? "");
        await write(frame([], finish, usage));
        return { usage };
      }
      case "response.failed":
      case "error":
        throw new UpstreamError(502, "Upstream Responses stream failed");
    }
  }
  throw new UpstreamError(502, "Upstream Responses stream ended before completion");
}
