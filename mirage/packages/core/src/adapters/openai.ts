import { guarded } from "./guarded.js";
import { isPublicHttpUrl } from "../capabilities/url-context.js";
import { InlineThinkSplitter, mapEffortToOpenAI, resolveModelQuirkProfile, resolveThinkingEffort, sanitizeSchema } from "../sanitizer/index.js";
import type { GenAIPart, GenAIRequestBody, SanitizerAuditEvent, UpstreamProfile } from "../types.js";
import {
  type AdapterContext, type AdapterOptions, type AdapterResult, UpstreamError,
  createSseWriter, endpoint, events, finishReason, formatUpstreamHttpError, frame, historyToolIds, imagePlaceholder, isContextOverflowText,
  maxTokens, normalizeImageMime, parseArguments, post, readJson, requireOk, systemText, tokenUsage,
} from "./shared.js";

type ContentPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };
interface Message {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ContentPart[] | null;
  tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
  reasoning_content?: string;
}

function contentOf(parts: ContentPart[]): Message["content"] {
  return parts.some(part => part.type === "image_url")
    ? parts
    : parts.map(part => part.type === "text" ? part.text : "").join("");
}

function contentParts(content: Message["content"]): ContentPart[] {
  return typeof content === "string" ? [{ type: "text", text: content }] : content ?? [];
}

export function buildOpenAIRequest(
  model: string, body: GenAIRequestBody, isStream: boolean, upstream: UpstreamProfile,
  opts: AdapterOptions, audits: SanitizerAuditEvent[],
): Record<string, unknown> {
  model = model.replace(/\[\d+[kKmM]\]$/, "").trim();
  const flags = upstream.sanitizer;
  const messages: Message[] = [];
  const ids = historyToolIds(audits);
  const system = systemText(body);
  if (system) messages.push({ role: "system", content: system });

  function append(message: Message): void {
    const previous = messages.at(-1);
    if (flags.normalizeRoleSequence && previous?.role === message.role && message.role !== "tool") {
      previous.content = contentOf([...contentParts(previous.content), ...contentParts(message.content)]);
      if (message.tool_calls) previous.tool_calls = [...previous.tool_calls ?? [], ...message.tool_calls];
      if (message.reasoning_content !== undefined) {
        previous.reasoning_content = (previous.reasoning_content ?? "") + message.reasoning_content;
      }
      if (previous.tool_calls && previous.content === "") previous.content = null;
      audits.push({ rule: "role_normalized", detail: "Merged consecutive " + message.role + " turns" });
      return;
    }
    messages.push(message);
  }

  const generation = body.generationConfig;
  const { effort } = resolveThinkingEffort(opts.effort, body);
  function image({ mimeType, data }: NonNullable<GenAIPart["inlineData"]>): ContentPart {
    if (!mimeType.toLowerCase().startsWith("image/")) {
      audits.push({ rule: "attachment_downgraded", detail: `Downgraded non-image ${mimeType} attachment for OpenAI Chat` });
      return { type: "text", text: `[Mirage: ${mimeType} attachment omitted — OpenAI Chat only accepts image/* inlineData]` };
    }
    const actualMime = normalizeImageMime(mimeType, data);
    return flags.downgradeImagesToText
      ? { type: "text", text: imagePlaceholder(actualMime, audits) }
      : { type: "image_url", image_url: { url: "data:" + actualMime + ";base64," + data } };
  }
  function fileRef({ mimeType, fileUri }: NonNullable<GenAIPart["fileData"]>): ContentPart {
    const lower = (mimeType ?? "").toLowerCase();
    if (lower.startsWith("image/") && isPublicHttpUrl(fileUri) && !flags.downgradeImagesToText) {
      return { type: "image_url", image_url: { url: fileUri } };
    }
    audits.push({ rule: "attachment_downgraded", detail: `Converted external fileData (${mimeType || "unknown"}) to safe text reference` });
    return { type: "text", text: `[Mirage: external file reference (${mimeType || "unknown"}) — ${fileUri}]` };
  }
  for (const turn of body.contents ?? []) {
    if (turn.role === "system") continue;
    const assistant = turn.role === "model";
    const parts: ContentPart[] = [];
    const calls: NonNullable<Message["tool_calls"]> = [];
    const thoughts: string[] = [];
    for (const part of turn.parts) {
      if (part.text !== undefined) {
        if (assistant && part.thought === true) thoughts.push(part.text);
        else parts.push({ type: "text", text: part.text });
      }
      if (part.inlineData) parts.push(image(part.inlineData));
      if (part.fileData) parts.push(fileRef(part.fileData));
      if (assistant && part.functionCall) {
        const { name, id, args } = part.functionCall;
        calls.push({ id: ids.register(name, id), type: "function", function: { name, arguments: JSON.stringify(args ?? {}) } });
      }
      if (part.functionResponse) {
        const { name, id, response, parts: attachments } = part.functionResponse;
        const toolId = ids.resolve(name, id);
        const content = JSON.stringify(response ?? null);
        if (toolId) append({ role: "tool", content, tool_call_id: toolId });
        else parts.push({ type: "text", text: "Tool result (" + name + "): " + content });
        for (const attachment of attachments ?? []) {
          if (attachment.inlineData) parts.push(image(attachment.inlineData));
          else if (attachment.text) parts.push({ type: "text", text: attachment.text });
        }
      }
    }
    let content = contentOf(parts);
    if (content === "" && calls.length) content = null;
    const message: Message = { role: assistant ? "assistant" : "user", content };
    if (calls.length) message.tool_calls = calls;
    const policy = flags.preserveReasoningContent ?? "auto";
    if (assistant && policy !== "strip" && (thoughts.length ||
      (calls.length && (policy === "always" || effort || generation?.thinkingConfig)))) {
      message.reasoning_content = thoughts.join("");
    }
    if (assistant && flags.normalizeRoleSequence && !content && !calls.length && !message.reasoning_content) {
      audits.push({ rule: "role_normalized", detail: "Skipped empty assistant turn" });
      continue;
    }
    if (assistant || parts.length) append(message);
  }

  // Self-heal orphan tool_calls (e.g. user clicked Stop before tool execution and sent a follow-up)
  let healedOrphans = 0;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg?.role !== "assistant" || !msg.tool_calls?.length) continue;
    let j = i + 1;
    const answered = new Set<string>();
    while (j < messages.length && messages[j]?.role === "tool") {
      const tid = messages[j]?.tool_call_id;
      if (tid) answered.add(tid);
      j++;
    }
    const missing = msg.tool_calls.filter(c => !answered.has(c.id));
    if (missing.length) {
      const synthetic: Message[] = missing.map(c => ({
        role: "tool",
        tool_call_id: c.id,
        content: JSON.stringify({ cancelled: true, message: "[Tool execution was cancelled by user]" }),
      }));
      messages.splice(j, 0, ...synthetic);
      healedOrphans += missing.length;
      i = j + synthetic.length - 1;
    }
  }
  if (healedOrphans > 0) {
    audits.push({
      rule: "role_normalized",
      detail: `Synthesized ${healedOrphans} placeholder tool result(s) for interrupted tool_call(s)`,
      count: healedOrphans,
    });
  }

  let tools = (body.tools ?? []).flatMap(tool => tool.functionDeclarations ?? []).map(declaration => {
    const parameters = declaration.parameters ?? { type: "object", properties: {} };
    return {
      type: "function",
      function: { ...declaration, parameters: flags.sanitizeSchema ? sanitizeSchema(parameters, audits) : parameters },
    };
  });
  const request: Record<string, unknown> = { model, messages, stream: isStream };
  const fcConfig = body.toolConfig?.functionCallingConfig;
  const allowedNames = (fcConfig?.allowedFunctionNames ?? []).filter((n): n is string => typeof n === "string" && n.length > 0);
  if (tools.length && allowedNames.length) {
    const allowSet = new Set(allowedNames);
    const narrowed = tools.filter(t => allowSet.has(t.function.name));
    if (narrowed.length) tools = narrowed;
  }
  if (tools.length) {
    request.tools = tools;
    const mode = fcConfig?.mode?.toUpperCase();
    if (mode === "NONE") {
      request.tool_choice = "none";
      audits.push({ rule: "tool_config_mapped", detail: "Mapped toolConfig NONE -> tool_choice: none" });
    } else if (mode === "ANY") {
      if (allowedNames.length === 1 && tools.some(t => t.function.name === allowedNames[0])) {
        request.tool_choice = { type: "function", function: { name: allowedNames[0] } };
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
  if (limit !== undefined) {
    if (profile.useMaxCompletionTokens) request.max_completion_tokens = limit;
    else request.max_tokens = limit;
  }
  const sampling = { temperature: generation?.temperature, top_p: generation?.topP, stop: generation?.stopSequences };
  for (const key of ["temperature", "top_p", "stop"] as const) {
    if (sampling[key] !== undefined && !omitSet.has(key)) request[key] = sampling[key];
  }
  if (effort && !opts.disableThinking) {
    request.reasoning_effort = mapEffortToOpenAI(effort);
    audits.push({ rule: "thinking_effort_mapped", detail: "Mapped OpenAI effort to " + request.reasoning_effort });
  } else if (opts.disableThinking) {
    if (profile.disableThinkingDialect === "thinking_disabled") {
      request.thinking = { type: "disabled" };
    } else if (profile.disableThinkingDialect === "enable_thinking_false") {
      request.enable_thinking = false;
    }
  }
  const wantsJson = generation?.responseMimeType?.toLowerCase() === "application/json" || Boolean(generation?.responseSchema);
  if (wantsJson) {
    const ensureJsonWord = (schemaNote?: string) => {
      const hasJsonWord = messages.some(m => typeof m.content === "string" && /\bjson\b/i.test(m.content));
      if (!hasJsonWord || schemaNote) {
        const note = schemaNote
          ? `Respond with valid raw JSON only (no markdown fences) matching this JSON Schema:\n${schemaNote}`
          : "Respond with valid raw JSON only (no markdown fences).";
        // Append to the latest user turn instead of mutating messages[0] (system), preserving prefix cache hit rate
        let injected = false;
        for (let i = messages.length - 1; i >= 0; i--) {
          const m = messages[i];
          if (m?.role === "user") {
            if (typeof m.content === "string") {
              m.content = m.content ? `${m.content}\n\n${note}` : note;
            } else if (Array.isArray(m.content)) {
              m.content = [...m.content, { type: "text", text: note }];
            } else {
              m.content = note;
            }
            injected = true;
            break;
          }
        }
        if (!injected) {
          messages.unshift({ role: "system", content: note });
        }
      }
    };
    if (generation?.responseSchema) {
      const cleanSchema = flags.sanitizeSchema ? sanitizeSchema(generation.responseSchema, audits) : generation.responseSchema;
      request.response_format = {
        type: "json_schema",
        json_schema: { name: "mirage_response", schema: cleanSchema },
      };
      ensureJsonWord();
      audits.push({ rule: "structured_output_mapped", detail: "Mapped responseSchema -> OpenAI response_format: json_schema" });
    } else {
      request.response_format = { type: "json_object" };
      ensureJsonWord();
      audits.push({ rule: "structured_output_mapped", detail: "Mapped responseMimeType -> OpenAI response_format: json_object" });
    }
  }
  if (isStream && opts.includeStreamOptions !== false) request.stream_options = { include_usage: true };
  return request;
}

interface OpenAIToolDelta {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}
interface OpenAIDelta {
  content?: string | null;
  reasoning_content?: string | null;
  reasoning?: string | null;
  tool_calls?: OpenAIToolDelta[];
}
interface OpenAIResponse {
  model?: string;
  choices?: Array<{ index?: number; delta?: OpenAIDelta; message?: OpenAIDelta; finish_reason?: string | null }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_cache_hit_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
    completion_tokens_details?: { reasoning_tokens?: number };
  } | null;
}

class ChoiceState {
  private readonly splitter?: InlineThinkSplitter;
  private readonly tools = new Map<number, { id?: string; name: string; args: string }>();
  constructor(private readonly ctx: AdapterContext) {
    if (ctx.upstream.sanitizer.extractInlineThinkTags) this.splitter = new InlineThinkSplitter();
  }

  add(delta: OpenAIDelta): GenAIPart[] {
    const parts: GenAIPart[] = [];
    const thought = delta.reasoning_content ?? delta.reasoning;
    if (thought) parts.push({ text: thought, thought: true });
    if (delta.content) {
      if (this.splitter) parts.push(...this.splitter.push(delta.content));
      else parts.push({ text: delta.content });
    }
    for (const [offset, tool] of (delta.tool_calls ?? []).entries()) {
      const index = tool.index ?? offset;
      const entry = this.tools.get(index) ?? { name: "", args: "" };
      if (tool.id) entry.id = tool.id;
      if (tool.function?.name) {
        const incoming = tool.function.name;
        if (!entry.name) entry.name = incoming;
        else if (incoming !== entry.name && !entry.name.endsWith(incoming)) entry.name += incoming;
      }
      entry.args += tool.function?.arguments ?? "";
      this.tools.set(index, entry);
    }
    return parts;
  }

  flush(includeTools = true): GenAIPart[] {
    const parts: GenAIPart[] = this.splitter?.flush() ?? [];
    if (this.splitter?.hasExtracted) {
      this.ctx.audits.push({ rule: "think_tag_extracted", detail: "Extracted inline thinking tags" });
    }
    if (includeTools) {
      for (const [, tool] of [...this.tools].sort(([a], [b]) => a - b)) {
        if (tool.name) parts.push({ functionCall: { id: tool.id, name: tool.name, args: parseArguments(tool.args, this.ctx, tool.name) } });
      }
    }
    this.tools.clear();
    return parts;
  }
}

function usageOf(value: OpenAIResponse["usage"]) {
  if (!value) return undefined;
  const cached = value.prompt_tokens_details?.cached_tokens ?? value.prompt_cache_hit_tokens;
  const thoughts = value.completion_tokens_details?.reasoning_tokens;
  return tokenUsage(value.prompt_tokens, value.completion_tokens, value.total_tokens, cached, thoughts);
}

export const executeOpenAI = guarded(requestUpstream);

async function requestUpstream(ctx: AdapterContext): Promise<AdapterResult> {
  const request = buildOpenAIRequest(ctx.model, ctx.body, ctx.isStream, ctx.upstream, ctx.options, ctx.audits);
  const headers = new Headers(ctx.upstream.customHeaders);
  headers.set("authorization", "Bearer " + ctx.upstream.apiKey);
  const url = endpoint(ctx.upstream.baseUrl, "/chat/completions", "v1");
  let response = await post(ctx, url, headers, request);
  if (response.status === 400 && (request.stream_options || request.response_format || request.max_tokens !== undefined || request.thinking !== undefined || request.enable_thinking !== undefined)) {
    const error = await response.text();
    let retried = false;
    if (request.stream_options && ctx.upstream.sanitizer.adaptiveStreamOptions && /stream_options|include_usage/i.test(error)) {
      delete request.stream_options;
      ctx.audits.push({ rule: "stream_options_downgraded", detail: "Retried without stream_options" });
      retried = true;
    }
    if (request.max_tokens !== undefined && /max_completion_tokens/i.test(error)) {
      request.max_completion_tokens = request.max_tokens;
      delete request.max_tokens;
      ctx.audits.push({ rule: "max_tokens_clamped", detail: "Auto-switched max_tokens -> max_completion_tokens on HTTP 400" });
      retried = true;
    }
    if ((request.thinking !== undefined || request.enable_thinking !== undefined) && /thinking|enable_thinking|unknown|unrecognized|extra_forbidden/i.test(error)) {
      delete request.thinking;
      delete request.enable_thinking;
      retried = true;
    }
    const rf = request.response_format as { type?: string; json_schema?: { schema?: unknown } } | undefined;
    if (rf?.type === "json_schema" && /response_format|json_schema/i.test(error)) {
      const schemaText = JSON.stringify(rf.json_schema?.schema ?? {});
      request.response_format = { type: "json_object" };
      const msgs = request.messages as Array<{ role: string; content: string | unknown }>;
      const note = `Output strictly valid raw JSON matching this schema (no markdown fences):\n${schemaText}`;
      if (msgs[0]?.role === "system" && typeof msgs[0].content === "string") {
        msgs[0].content = msgs[0].content + "\n\n" + note;
      } else {
        msgs.unshift({ role: "system", content: note });
      }
      ctx.audits.push({ rule: "structured_output_mapped", detail: "Downgraded json_schema -> json_object + schema prompt on HTTP 400" });
      retried = true;
    }
    if (!retried) {
      throw new UpstreamError(400, formatUpstreamHttpError(400, error), undefined, isContextOverflowText(error));
    }
    response = await post(ctx, url, headers, request);
  }
  await requireOk(response);
  if (!ctx.isStream) {
    const result = await readJson<OpenAIResponse>(response);
    ctx.onReceipt?.({ model: result.model, input: result.usage?.prompt_tokens, output: result.usage?.completion_tokens,
      cacheRead: result.usage?.prompt_tokens_details?.cached_tokens ?? result.usage?.prompt_cache_hit_tokens });
    const usage = usageOf(result.usage);
    if (!result.choices?.length) throw new UpstreamError(502, "Upstream response has no choices");
    const candidates = result.choices.flatMap((choice, index) => {
      const state = new ChoiceState(ctx);
      const truncated = choice.finish_reason === "length";
      const parts = [...state.add(choice.message ?? {}), ...state.flush(!truncated)];
      return frame(parts, finishReason(choice.finish_reason ?? "stop"), undefined, choice.index ?? index).candidates ?? [];
    });
    return { response: { candidates, usageMetadata: usage }, usage };
  }

  const write = createSseWriter(ctx);
  const states = new Map<number, ChoiceState>();
  let usage: AdapterResult["usage"];
  let emitted = false;
  let terminated = false;
  for await (const event of events<OpenAIResponse>(response)) {
    for (const [index, choice] of (event.choices ?? []).entries()) {
      const id = choice.index ?? index;
      const state = states.get(id) ?? new ChoiceState(ctx);
      states.set(id, state);
      const parts = state.add(choice.delta ?? {});
      if (choice.finish_reason) {
        const truncated = choice.finish_reason === "length";
        parts.push(...state.flush(!truncated));
        states.delete(id);
        terminated = true;
      }
      if (parts.length || choice.finish_reason) {
        await write(frame(parts, choice.finish_reason ? finishReason(choice.finish_reason) : undefined, undefined, id));
        emitted = true;
      }
    }
    const currentUsage = usageOf(event.usage);
    if (currentUsage) {
      usage = currentUsage;
      await write(frame([], undefined, usage));
      emitted = true;
    }
  }
  for (const [index, state] of states) {
    // Premature EOF without a terminal finish_reason: flush buffered text only, never emit truncated tool calls.
    const parts = state.flush(false);
    if (!parts.length) continue;
    await write(frame(parts, "OTHER", undefined, index));
    emitted = true;
    terminated = true;
  }
  if (emitted && !terminated) {
    await write(frame([], "OTHER", usage));
  }
  if (!emitted) throw new UpstreamError(502, "Upstream sent no SSE frames");
  return { usage };
}
