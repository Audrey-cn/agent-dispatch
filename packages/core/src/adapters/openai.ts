import { originalSearch } from "./search-tools.js";
import { replayAssistantMedia } from "../media.js";
import { guarded } from "./guarded.js";
import { normalizeImageMime } from "./image-mime.js";
import { isPublicHttpUrl } from "../capabilities/url-context.js";
import { InlineThinkSplitter, isPlainObjectSchema, mapEffortToOpenAI, resolveModelQuirkProfile, resolveThinkingEffort, resolveToolParametersSchema, sanitizeSchema } from "../sanitizer/index.js";
import type { GenAIPart, GenAIRequestBody, SanitizerAuditEvent, UpstreamProfile } from "../types.js";
import {
  type AdapterContext, type AdapterOptions, type AdapterResult, UpstreamError,
  checkImageRejection, createSseWriter, endpoint, events, finishReason, formatUpstreamHttpError, frame, historyToolIds, imagePlaceholder, isContextOverflowText,
  maxTokens, parseArguments, post, readJson, requireOk, systemText, tokenUsage,
} from "./shared.js";

type ContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } }
  | { type: "file"; file: { filename: string; file_data: string } };
interface Message {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ContentPart[] | null;
  tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
  reasoning_content?: string;
}

function contentOf(parts: ContentPart[]): Message["content"] {
  return parts.some(part => part.type !== "text")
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
  const thinking = generation?.thinkingConfig;
  const replayReasoning = effort || (thinking && thinking.thinkingMode !== "disabled");
  function image({ mimeType, data }: NonNullable<GenAIPart["inlineData"]>): ContentPart {
    if (!mimeType.toLowerCase().startsWith("image/")) {
      audits.push({ rule: "attachment_downgraded", detail: `Downgraded non-image ${mimeType} attachment for OpenAI Chat` });
      return { type: "text", text: `[Dispatch: ${mimeType} attachment omitted — OpenAI Chat only accepts image/* inlineData]` };
    }
    const actualMime = normalizeImageMime(mimeType, data);
    return flags.downgradeImagesToText
      ? { type: "text", text: imagePlaceholder(actualMime, audits) }
      : { type: "image_url", image_url: { url: "data:" + actualMime + ";base64," + data } };
  }
  function fileRef({ mimeType, fileUri }: NonNullable<GenAIPart["fileData"]>): ContentPart {
    const lower = (mimeType ?? "").toLowerCase();
    if (lower.startsWith("image/")) {
      if (flags.downgradeImagesToText) return { type: "text", text: imagePlaceholder(lower, audits) };
      if (isPublicHttpUrl(fileUri)) return { type: "image_url", image_url: { url: fileUri } };
    }
    audits.push({ rule: "attachment_downgraded", detail: `Converted external fileData (${mimeType || "unknown"}) to safe text reference` });
    return { type: "text", text: `[Dispatch: external file omitted (${mimeType || "unknown"})]` };
  }
  function upload(part: NonNullable<GenAIPart["inlineData"]>): ContentPart {
    if (part.mimeType.toLowerCase() === "application/pdf") {
      return { type: "file", file: { filename: "attachment.pdf", file_data: "data:application/pdf;base64," + part.data } };
    }
    return image(part);
  }
  const deferredUsers: Message[] = [];
  const unanswered = new Map<string, { name: string; original?: string }>();
  let collectingResults = false;
  function flushUsers(): void {
    for (const message of deferredUsers.splice(0)) append(message);
    collectingResults = false;
  }
  for (const turn of replayAssistantMedia(body.contents ?? [], audits)) {
    if (turn.role === "system") continue;
    const assistant = turn.role === "model";
    if (assistant) {
      flushUsers();
      if (messages.at(-1)?.role !== "assistant" || !flags.normalizeRoleSequence) {
        for (const { name, original } of unanswered.values()) ids.resolve(name, original);
        unanswered.clear();
      }
    }
    const parts: ContentPart[] = [];
    const calls: NonNullable<Message["tool_calls"]> = [];
    const thoughts: string[] = [];
    for (const part of turn.parts) {
      if (part.text !== undefined) {
        if (assistant && part.thought === true) thoughts.push(part.text);
        else parts.push({ type: "text", text: part.text });
      }
      if (part.inlineData) parts.push(upload(part.inlineData));
      if (part.fileData) parts.push(fileRef(part.fileData));
      if (assistant && part.functionCall) {
        const { name, id, args } = part.functionCall;
        const nativeId = ids.register(name, id);
        unanswered.set(nativeId, { name, original: id });
        calls.push({ id: nativeId, type: "function", function: { name, arguments: JSON.stringify(args ?? {}) } });
      }
      if (part.functionResponse) {
        const { name, id, response, parts: attachments } = part.functionResponse;
        const toolId = ids.resolve(name, id);
        const toolText = attachments?.flatMap(attachment => attachment.text === undefined ? [] : [attachment.text]) ?? [];
        const content = toolText.length
          ? [typeof response === "string" ? response : JSON.stringify(response ?? null), ...toolText].filter(Boolean).join("\n")
          : JSON.stringify(response ?? null);
        if (toolId && unanswered.delete(toolId)) {
          append({ role: "tool", content, tool_call_id: toolId });
          collectingResults = true;
        }
        else parts.push({ type: "text", text: "Tool result (" + name + "): " + content });
        for (const attachment of attachments ?? []) {
          if (attachment.inlineData) {
            if (!/^(image\/|application\/pdf$)/i.test(attachment.inlineData.mimeType)) {
              throw new UpstreamError(400, "Unsupported Chat Completions tool attachment MIME type");
            }
            parts.push(upload(attachment.inlineData));
          }
          if (attachment.fileData) {
            if (!/^image\//i.test(attachment.fileData.mimeType ?? "")) {
              throw new UpstreamError(400, "Chat Completions tool URL attachments require an image MIME type");
            }
            if (!flags.downgradeImagesToText && !isPublicHttpUrl(attachment.fileData.fileUri)) {
              throw new UpstreamError(400, "Tool attachment URL must be a public HTTP or HTTPS URL without credentials");
            }
            parts.push(fileRef(attachment.fileData));
          }
        }
      }
    }
    let content = contentOf(parts);
    if (content === "" && calls.length) content = null;
    const message: Message = { role: assistant ? "assistant" : "user", content };
    if (calls.length) message.tool_calls = calls;
    const policy = flags.preserveReasoningContent ?? "auto";
    if (assistant && policy !== "strip" && (thoughts.length ||
      (calls.length && (policy === "always" || replayReasoning)))) {
      message.reasoning_content = thoughts.join("");
    }
    if (assistant && flags.normalizeRoleSequence && !content && !calls.length && !message.reasoning_content) {
      audits.push({ rule: "role_normalized", detail: "Skipped empty assistant turn" });
      continue;
    }
    if (assistant || parts.length) {
      if (!assistant && collectingResults) deferredUsers.push(message);
      else append(message);
    }
    if (calls.length) collectingResults = true;
  }
  flushUsers();

  // Preserve replay validity when the supplied history lacks a result.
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
        content: JSON.stringify({ status: "unknown", message: "[Tool result missing from history; execution status unknown]" }),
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
    const fn: { name: string; description?: string; parameters: Record<string, unknown> } = {
      name: declaration.name,
      ...(declaration.description !== undefined ? { description: declaration.description } : {}),
      parameters: resolveToolParametersSchema(declaration, flags.sanitizeSchema, audits),
    };
    return {
      type: "function",
      function: fn,
    };
  });
  const request: Record<string, unknown> = { model, messages, stream: isStream };
  const search = originalSearch(body, "openai");
  if (search) request.web_search_options = search.tool;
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
      if (isPlainObjectSchema(cleanSchema)) {
        request.response_format = {
          type: "json_schema",
          json_schema: { name: "dispatch_response", schema: cleanSchema },
        };
        ensureJsonWord();
        audits.push({ rule: "structured_output_mapped", detail: "Mapped responseSchema -> OpenAI response_format: json_schema" });
      } else {
        request.response_format = { type: "json_object" };
        ensureJsonWord();
        audits.push({ rule: "structured_output_mapped", detail: "Mapped responseMimeType -> OpenAI response_format: json_object" });
      }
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
  refusal?: string | null;
  reasoning_content?: string | null;
  reasoning?: string | null;
  tool_calls?: OpenAIToolDelta[];
}
interface OpenAIResponse {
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
      if (tool.id && entry.id && entry.id !== tool.id) throw new UpstreamError(502, "Conflicting tool call IDs");
      if (tool.id) entry.id = tool.id;
      if (this.ctx.isStream && (tool.function?.arguments || (tool.function?.name && !entry.name))) {
        this.ctx.onStreamProgress?.();
      }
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

  get pendingTools() { return this.tools.size > 0; }

  flush(includeTools = true): GenAIPart[] {
    const parts: GenAIPart[] = this.splitter?.flush() ?? [];
    if (this.splitter?.hasExtracted) {
      this.ctx.audits.push({ rule: "think_tag_extracted", detail: "Extracted inline thinking tags" });
    }
    if (!includeTools && this.tools.size) {
      this.ctx.onUnsafeTool?.();
      this.ctx.audits.push({ rule: "tool_arguments_missing", detail: "Withheld unfinished tool calls" });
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
  if (response.status === 400 && !ctx.options.singlePost && (request.stream_options || request.response_format || request.max_tokens !== undefined || request.thinking !== undefined || request.enable_thinking !== undefined)) {
    const error = await response.text();
    checkImageRejection(response, error);
    if (isContextOverflowText(error)) throw new UpstreamError(400, formatUpstreamHttpError(400, error), undefined, true);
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
    if ((request.thinking !== undefined || request.enable_thinking !== undefined) && /\b(?:enable_)?thinking\b/i.test(error)) {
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
    const usage = usageOf(result.usage);
    if (usage) ctx.onUsage?.(usage);
    if (!result.choices?.length) throw new UpstreamError(502, "Upstream response has no choices");
    const candidates = result.choices.flatMap((choice, index) => {
      const state = new ChoiceState(ctx);
      let finish = finishReason(choice.finish_reason ?? (ctx.options.requireCompleteText ? "" : "stop"));
      if (ctx.options.requireCompleteText) {
        if (choice.message?.refusal) finish = "SAFETY";
        else if (finish === "STOP" && choice.finish_reason !== "stop") finish = "OTHER";
      }
      const parts = [...state.add(choice.message ?? {}), ...state.flush(finish === "STOP")];
      return frame(parts, finish, undefined, choice.index ?? index).candidates ?? [];
    });
    return { response: { candidates, usageMetadata: usage }, usage };
  }

  const write = createSseWriter(ctx);
  const states = new Map<number, ChoiceState>();
  let usage: AdapterResult["usage"];
  let emitted = false;
  const finished = new Set<number>();
  let done = false;
  for await (const event of events<OpenAIResponse>(response, () => { done = true; })) {
    const currentUsage = usageOf(event.usage);
    if (currentUsage) ctx.onUsage?.(currentUsage);
    for (const [index, choice] of (event.choices ?? []).entries()) {
      const id = choice.index ?? index;
      if (finished.has(id)) continue;
      const state = states.get(id) ?? new ChoiceState(ctx);
      states.set(id, state);
      const parts = state.add(choice.delta ?? {});
      if (choice.finish_reason) {
        parts.push(...state.flush(finishReason(choice.finish_reason) === "STOP"));
        states.delete(id);
        finished.add(id);
      }
      if (parts.length || choice.finish_reason) {
        await write(frame(parts, choice.finish_reason ? finishReason(choice.finish_reason) : undefined, undefined, id));
        emitted = true;
      }
    }
    if (currentUsage) {
      usage = currentUsage;
      await write(frame([], undefined, usage));
      emitted = true;
    }
  }
  for (const [index, state] of states) {
    if (state.pendingTools) {
      ctx.audits.push({ rule: "tool_arguments_missing", detail: "Missing tool finish marker. No tool call forwarded." });
      throw new UpstreamError(502, "Upstream returned incomplete tool arguments");
    }
    const parts = state.flush(false);
    if (parts.length || done) await write(frame(parts, done ? "OTHER" : undefined, undefined, index));
    if (parts.length) emitted = true;
  }
  if (!emitted) throw new UpstreamError(502, "Upstream sent no SSE frames");
  if (!done && (states.size || !finished.size)) throw new UpstreamError(502, "Upstream response was interrupted");
  return { usage };
}
