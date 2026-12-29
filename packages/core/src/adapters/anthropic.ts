import { originalSearch } from "./search-tools.js";
import { replayAssistantMedia } from "../media.js";
import { guarded } from "./guarded.js";
import { normalizeImageMime } from "./image-mime.js";
import { isPublicHttpUrl } from "../capabilities/url-context.js";
import { mapEffortToAnthropicBudget, mapEffortToAnthropicEffort, parseModelEffort, resolveThinkingEffort, resolveToolParametersSchema, sanitizeSchema, usesResponsiveGuard } from "../sanitizer/index.js";
import type { GenAIPart, GenAIRequestBody, SanitizerAuditEvent, UpstreamProfile } from "../types.js";
import {
  type AdapterContext, type AdapterOptions, type AdapterResult, UpstreamError,
  checkImageRejection, coerceToolArgsBySchema, createSseWriter, endpoint, events, finishReason, formatUpstreamHttpError, frame, historyToolIds, imagePlaceholder, isContextOverflowText,
  maxTokens, parseArguments, post, readJson, requireOk, systemText, tokenUsage,
} from "./shared.js";

interface AnthropicBlock {
  type: string;
  text?: string;
  thinking?: string;
  signature?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
}

function isAdaptiveAnthropicModel(model: string): boolean {
  const bare = parseModelEffort(model.trim()).slotId.toLowerCase().split("/").pop()!.replace(/\[\d+[km]\]$/, "").replace(/\./g, "-");
  return /^claude-haiku-5(?:-|$)/.test(bare);
}

export function buildAnthropicRequest(
  model: string, body: GenAIRequestBody, isStream: boolean, upstream: UpstreamProfile,
  opts: AdapterOptions, audits: SanitizerAuditEvent[], allowPromptCache = true,
): Record<string, unknown> {
  model = model.replace(/\[\d+[kKmM]\]$/, "").trim();
  const messages: Array<{ role: "user" | "assistant"; content: Record<string, unknown>[] }> = [];
  const ids = historyToolIds(audits);
  const unanswered = new Map<string, { name: string; original?: string }>();
  const flags = upstream.sanitizer;
  function attachment({ mimeType, data }: NonNullable<GenAIPart["inlineData"]>, tool = false): Record<string, unknown> {
    const lower = mimeType.toLowerCase();
    if (lower === "application/pdf") {
      audits.push({ rule: "pdf_document_mapped", detail: "Mapped PDF inlineData to native Anthropic document block" });
      return { type: "document", source: { type: "base64", media_type: "application/pdf", data } };
    }
    if (lower === "text/plain") {
      return { type: "document", source: { type: "text", media_type: "text/plain", data: Buffer.from(data, "base64").toString("utf8") } };
    }
    if (!lower.startsWith("image/")) {
      if (tool) throw new UpstreamError(400, "Unsupported Anthropic tool attachment MIME type");
      audits.push({ rule: "attachment_downgraded", detail: `Downgraded unsupported ${mimeType} attachment for Anthropic` });
      return { type: "text", text: `[Dispatch: ${mimeType} attachment omitted — unsupported by Anthropic Messages API]` };
    }
    const actualMime = normalizeImageMime(mimeType, data);
    return flags.downgradeImagesToText
      ? { type: "text", text: imagePlaceholder(actualMime, audits) }
      : { type: "image", source: { type: "base64", media_type: actualMime, data } };
  }

  function fileRef({ mimeType, fileUri }: NonNullable<GenAIPart["fileData"]>, tool = false): Record<string, unknown> {
    const lower = (mimeType ?? "").toLowerCase();
    if (lower.startsWith("image/") && flags.downgradeImagesToText) return { type: "text", text: imagePlaceholder(lower, audits) };
    if (isPublicHttpUrl(fileUri)) {
      if (lower.startsWith("image/")) {
        return { type: "image", source: { type: "url", url: fileUri } };
      }
      if (lower === "application/pdf") {
        audits.push({ rule: "pdf_document_mapped", detail: "Mapped PDF fileData URL to native Anthropic document block" });
        return { type: "document", source: { type: "url", url: fileUri } };
      }
    }
    if (tool) throw new UpstreamError(400, "Anthropic tool attachment requires a public image or PDF URL without credentials");
    audits.push({ rule: "attachment_downgraded", detail: `Converted external fileData (${mimeType || "unknown"}) to safe text reference` });
    return { type: "text", text: `[Dispatch: external file omitted (${mimeType || "unknown"})]` };
  }

  for (const turn of replayAssistantMedia(body.contents ?? [], audits)) {
    if (turn.role === "system") continue;
    const role = turn.role === "model" ? "assistant" : "user";
    if (role === "assistant" && messages.at(-1)?.role !== "assistant") {
      for (const { name, original } of unanswered.values()) ids.resolve(name, original);
      unanswered.clear();
    }
    const content: Record<string, unknown>[] = [];
    const results: Record<string, unknown>[] = [];
    let thought = "";
    for (const part of turn.parts) {
      if (part.thought && role === "assistant") {
        thought += part.text ?? "";
        if (part.thoughtSignature) {
          content.push({ type: "thinking", thinking: thought, signature: part.thoughtSignature });
          thought = "";
        }
      } else if (part.text) {
        content.push({ type: "text", text: part.text });
      }
      if (part.inlineData) content.push(attachment(part.inlineData));
      if (part.fileData) content.push(fileRef(part.fileData));
      if (part.functionCall && role === "assistant") {
        const { name, id, args } = part.functionCall;
        const nativeId = ids.register(name, id);
        unanswered.set(nativeId, { name, original: id });
        content.push({ type: "tool_use", id: nativeId, name, input: args ?? {} });
      }
      if (part.functionResponse && role === "user") {
        const { name, id, response, parts: attachments } = part.functionResponse;
        const idForResult = ids.resolve(name, id);
        const error = response && typeof response === "object" && "is_error" in response && response.is_error === true
          ? response : undefined;
        const result = typeof response === "string" ? response :
          error && "error" in error && typeof error.error === "string" && Object.keys(error).length === 2 ? error.error :
            JSON.stringify(response ?? null);
        const extraParts = (attachments ?? []).flatMap(part => [
          ...(part.text ? [{ type: "text", text: part.text }] : []),
          ...(part.inlineData ? [attachment(part.inlineData, true)] : []),
          ...(part.fileData ? [fileRef(part.fileData, true)] : []),
        ]);
        if (idForResult && unanswered.delete(idForResult)) {
          if (extraParts.length && result) extraParts.unshift({ type: "text", text: result });
          results.push({
            type: "tool_result", tool_use_id: idForResult,
            ...(error ? { is_error: true } : {}),
            ...(extraParts.length ? { content: extraParts } : result ? { content: result } : {}),
          });
        } else {
          content.push({ type: "text", text: "Tool result (" + name + "): " + result }, ...extraParts);
        }
      }
    }
    const isOfficialAnthropic = /anthropic\.com/i.test(upstream.baseUrl);
    if (thought && role === "assistant" && flags.preserveReasoningContent !== "strip" && !isOfficialAnthropic) {
      const hasToolUse = content.some(block => block.type === "tool_use");
      if (hasToolUse || flags.preserveReasoningContent === "always") {
        content.unshift({ type: "thinking", thinking: thought });
      }
    }
    if (!content.length && !results.length) continue;
    const previous = messages.at(-1);
    if (previous?.role === role) {
      const priorResults = previous.content.filter(block => block.type === "tool_result");
      const priorContent = previous.content.filter(block => block.type !== "tool_result");
      previous.content = [...priorResults, ...results, ...priorContent, ...content];
      audits.push({ rule: "role_normalized", detail: "Merged consecutive " + role + " turns" });
    } else {
      messages.push({ role, content: [...results, ...content] });
    }
  }

  // Preserve replay validity when the supplied history lacks a result.
  let healedOrphans = 0;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg?.role !== "assistant") continue;
    const toolUseIds = msg.content
      .filter(b => b.type === "tool_use" && typeof b.id === "string")
      .map(b => b.id as string);
    if (!toolUseIds.length) continue;
    const next = messages[i + 1];
    const answered = new Set<string>(
      next?.role === "user"
        ? next.content.filter(b => b.type === "tool_result" && typeof b.tool_use_id === "string").map(b => b.tool_use_id as string)
        : [],
    );
    const missing = toolUseIds.filter(id => !answered.has(id));
    if (!missing.length) continue;
    const synthetic: Record<string, unknown>[] = missing.map(id => ({
      type: "tool_result",
      tool_use_id: id,
      is_error: true,
      content: "[Tool result missing from history; execution status unknown]",
    }));
    if (next?.role === "user") {
      next.content = [...synthetic, ...next.content];
    } else {
      messages.splice(i + 1, 0, { role: "user", content: synthetic });
      i++;
    }
    healedOrphans += missing.length;
  }
  if (healedOrphans > 0) {
    audits.push({
      rule: "role_normalized",
      detail: `Synthesized ${healedOrphans} placeholder tool_result(s) for interrupted tool_use(s)`,
      count: healedOrphans,
    });
  }

  const config = body.generationConfig;
  const cap = opts.maxOutputTokensCap ?? flags.maxOutputTokensCap;
  const request: Record<string, unknown> = { model, messages, stream: isStream };
  let limit = maxTokens(body, upstream, opts, audits) ?? 4096;
  const thinking = config?.thinkingConfig;
  const { effort, budgetTokens } = resolveThinkingEffort(opts.effort, body);
  const explicitBudget = opts.budgetTokens ?? budgetTokens;
  const thinkingMode = thinking?.thinkingMode;
  const userBudget = explicitBudget ?? thinking?.thinkingBudget;
  const responsive = usesResponsiveGuard(upstream);
  const tooSmall = userBudget !== undefined && userBudget >= 0 && userBudget < 1024;
  if (opts.disableThinking || thinkingMode === "disabled") {
    request.thinking = { type: "disabled" };
  } else if (thinkingMode === "adaptive" || (isAdaptiveAnthropicModel(model) && (effort || thinking || explicitBudget))) {
    if (thinkingMode !== "adaptive" && responsive && tooSmall) {
      request.thinking = { type: "disabled" };
      audits.push({ rule: "thinking_effort_mapped", detail: "Disabled thinking within the requested output budget" });
    } else {
      request.thinking = { type: "adaptive" };
      const mappedEffort = effort ? mapEffortToAnthropicEffort(effort) : undefined;
      if (mappedEffort) request.output_config = { effort: mappedEffort };
      audits.push({
        rule: "thinking_effort_mapped",
        detail: mappedEffort ? "Mapped Anthropic adaptive thinking to " + mappedEffort : "Mapped Anthropic adaptive thinking",
      });
    }
  } else if (effort || thinking || explicitBudget) {
    const requested = mapEffortToAnthropicBudget(effort ?? "medium", explicitBudget);
    // Legacy effort aliases can expand max_tokens. In responsive mode a mapped
    // effort must fit inside the request and leave room for an actual answer.
    const fits = explicitBudget !== undefined && requested >= 1024 && requested < limit;
    const ceiling = responsive && !fits ? Math.floor(limit / 2) : (cap ?? Infinity) - 1;
    const budget = Math.min(Math.max(1024, Math.floor(requested)), ceiling);
    if (responsive && (budget < 1024 || tooSmall)) {
      request.thinking = { type: "disabled" };
      audits.push({ rule: "thinking_effort_mapped", detail: "Disabled thinking within the requested output budget" });
    } else {
      if (budget < 1024) throw new UpstreamError(400, "Anthropic thinking requires a token cap above 1024");
      if (!responsive) limit = Math.max(limit, budget + 1);
      request.thinking = { type: "enabled", budget_tokens: budget };
      audits.push({ rule: "thinking_effort_mapped", detail: "Mapped Anthropic thinking budget to " + budget });
    }
  } else if (config?.temperature !== undefined && !flags.omitParams?.includes("temperature")) {
    request.temperature = config.temperature;
  }
  request.max_tokens = limit;
  if (!request.thinking) {
    if (config?.topP !== undefined && !flags.omitParams?.includes("top_p")) request.top_p = config.topP;
    if (config?.topK !== undefined) request.top_k = config.topK;
  }
  if (config?.stopSequences !== undefined && !flags.omitParams?.includes("stop")) request.stop_sequences = config.stopSequences;
  const system = systemText(body);
  let jsonRule = "";
  if (config?.responseMimeType?.toLowerCase() === "application/json" || config?.responseSchema) {
    const schemaHint = config.responseSchema
      ? `\nRequired JSON Schema:\n${JSON.stringify(flags.sanitizeSchema ? sanitizeSchema(config.responseSchema, audits) : config.responseSchema)}`
      : "";
    jsonRule = `Return strictly valid raw JSON only. Do NOT wrap output in markdown code fences or include any commentary.${schemaHint}`;
    audits.push({ rule: "structured_output_mapped", detail: "Injected strict JSON Schema output constraint for Anthropic" });
  }
  let tools: Array<Record<string, unknown>> = (body.tools ?? []).flatMap(tool => tool.functionDeclarations ?? []).map(tool => ({
    name: tool.name,
    ...(tool.description !== undefined ? { description: tool.description } : {}),
    input_schema: resolveToolParametersSchema(tool, flags.sanitizeSchema, audits),
  }));
  const fcConfig = body.toolConfig?.functionCallingConfig;
  const allowedNames = (fcConfig?.allowedFunctionNames ?? []).filter((n): n is string => typeof n === "string" && n.length > 0);
  if (tools.length && allowedNames.length) {
    const allowSet = new Set(allowedNames);
    const narrowed = tools.filter(t => typeof t.name === "string" && allowSet.has(t.name));
    if (narrowed.length) tools = narrowed;
  }
  const search = originalSearch(body, "anthropic");
  if (search) tools.push(search.tool);
  const useCache = allowPromptCache && flags.autoPromptCaching !== false &&
    (system.length >= 512 || tools.length >= 2 || messages.length >= 2);
  let breakpoints = 0;
  if (system || jsonRule) {
    if (useCache && system) {
      const sysBlocks: Array<Record<string, unknown>> = [
        { type: "text", text: system, cache_control: { type: "ephemeral" } },
      ];
      // Keep ephemeral per-turn JSON schema constraint in a separate trailing uncached block so the static system prefix stays 100% cache-hot
      if (jsonRule) sysBlocks.push({ type: "text", text: jsonRule });
      request.system = sysBlocks;
      breakpoints++;
    } else {
      request.system = system && jsonRule ? `${system}\n\n${jsonRule}` : (system || jsonRule);
    }
  }
  if (tools.length) {
    if (useCache) {
      tools[tools.length - 1] = { ...tools[tools.length - 1], cache_control: { type: "ephemeral" } };
      breakpoints++;
    }
    request.tools = tools;
    const mode = fcConfig?.mode?.toUpperCase();
    const thinkingType = (request.thinking as { type?: string } | undefined)?.type;
    const thinkingEnabled = thinkingType === "enabled" || thinkingType === "adaptive";
    if (mode === "NONE") {
      request.tool_choice = { type: "none" };
      audits.push({ rule: "tool_config_mapped", detail: "Mapped toolConfig NONE -> Anthropic tool_choice: none" });
    } else if (mode === "ANY") {
      if (thinkingEnabled) {
        // Anthropic rejects forced tool_choice (any/tool) when extended thinking is enabled -> downgrade to auto safely
        request.tool_choice = { type: "auto" };
        audits.push({ rule: "tool_config_mapped", detail: "Downgraded toolConfig ANY -> auto (Anthropic thinking incompatibility guard)" });
      } else if (allowedNames.length === 1 && tools.some(t => t.name === allowedNames[0])) {
        request.tool_choice = { type: "tool", name: allowedNames[0] };
        audits.push({ rule: "tool_config_mapped", detail: `Mapped toolConfig ANY -> forced Anthropic tool ${allowedNames[0]}` });
      } else {
        request.tool_choice = { type: "any" };
        audits.push({ rule: "tool_config_mapped", detail: "Mapped toolConfig ANY -> Anthropic tool_choice: any" });
      }
    } else if (mode === "AUTO") {
      request.tool_choice = { type: "auto" };
      audits.push({ rule: "tool_config_mapped", detail: "Mapped toolConfig AUTO -> Anthropic tool_choice: auto" });
    }
  }
  if (useCache && messages.length >= 2) {
    const prevTurn = messages[messages.length - 2];
    const blocks = prevTurn?.content ?? [];
    // Anthropic allows cache_control on text, tool_result, and tool_use (never thinking/redacted_thinking)
    for (let i = blocks.length - 1; i >= 0; i--) {
      const blk = blocks[i];
      if (blk && (blk.type === "text" || blk.type === "tool_result" || blk.type === "tool_use")) {
        blk.cache_control = { type: "ephemeral" };
        breakpoints++;
        break;
      }
    }
  }
  if (breakpoints > 0) {
    audits.push({
      rule: "prompt_cache_injected",
      detail: `Injected ${breakpoints} Anthropic ephemeral prompt cache breakpoint(s)`,
      count: breakpoints,
    });
  }
  return request;
}

function blockPart(block: AnthropicBlock, ctx?: AdapterContext): GenAIPart | undefined {
  if (block.type === "text" && block.text) return { text: block.text };
  if (block.type === "thinking" && (block.thinking || block.signature)) {
    return { text: block.thinking ?? "", thought: true, thoughtSignature: block.signature };
  }
  if (block.type === "tool_use" && block.name) {
    const rawArgs = block.input ?? {};
    const args = ctx ? coerceToolArgsBySchema(block.name, rawArgs, ctx) : rawArgs;
    return { functionCall: { id: block.id, name: block.name, args } };
  }
  return undefined;
}

interface MessageUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

function anthropicUsage(input?: number, output?: number, cacheRead?: number, cacheCreate?: number) {
  if (input === undefined && output === undefined && cacheRead === undefined && cacheCreate === undefined) return undefined;
  const cached = cacheRead ?? 0;
  const created = cacheCreate ?? 0;
  const prompt = (input ?? 0) + cached + created;
  const out = output ?? 0;
  return tokenUsage(prompt, out, prompt + out, cached || undefined, undefined, created || undefined);
}
interface AnthropicMessage {
  content?: AnthropicBlock[];
  usage?: MessageUsage;
  stop_reason?: string;
}
interface AnthropicEvent {
  type: string;
  index?: number;
  content_block?: AnthropicBlock;
  message?: AnthropicMessage;
  delta?: { type?: string; text?: string; thinking?: string; signature?: string; partial_json?: string; stop_reason?: string };
  usage?: MessageUsage;
}

export const executeAnthropic = guarded(requestUpstream);

async function requestUpstream(ctx: AdapterContext): Promise<AdapterResult> {
  const preAuditLen = ctx.audits.length;
  let request = buildAnthropicRequest(ctx.model, ctx.body, ctx.isStream, ctx.upstream, ctx.options, ctx.audits, true);
  const injectedCache = ctx.audits.slice(preAuditLen).some(a => a.rule === "prompt_cache_injected");
  const headers = new Headers(ctx.upstream.customHeaders);
  headers.delete("authorization");
  headers.set("x-api-key", ctx.upstream.apiKey);
  headers.set("anthropic-version", ctx.upstream.anthropicVersion ?? "2023-06-01");
  const url = endpoint(ctx.upstream.baseUrl, "/messages", "v1", true);
  let response = await post(ctx, url, headers, request);
  // Auto-heal DeepSeek/MiMo/Ark Anthropic endpoints that reject assistant tool_use turns missing a leading thinking block
  // BEFORE stripping cache_control, so prompt caching stays intact!
  const patchMissingThinkingBlocks = (reqObj: Record<string, unknown>): boolean => {
    if (!Array.isArray(reqObj.messages)) return false;
    const msgs = reqObj.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    let patched = false;
    for (const m of msgs) {
      if (m.role === "assistant" && Array.isArray(m.content) &&
          m.content.some(b => b.type === "tool_use") &&
          !m.content.some(b => b.type === "thinking")) {
        m.content.unshift({ type: "thinking", thinking: "" });
        patched = true;
      }
    }
    return patched;
  };
  // Consume each explicit rejection once. A second repair is possible only
  // when removing cache_control exposes a missing thinking block.
  for (let retry = 0; !ctx.options.singlePost && response.status === 400 && retry < 2; retry++) {
    const errorText = await response.text().catch(() => "");
    checkImageRejection(response, errorText);
    if (isContextOverflowText(errorText)) {
      throw new UpstreamError(400, formatUpstreamHttpError(400, errorText), undefined, true);
    }
    const missingThinking = /\breasoning_content\b|\bthinking[ _-]+blocks?\b|\b(?:expected|missing|required|must (?:begin|start) with)\b.{0,24}\bthinking\b/i;
    if (missingThinking.test(errorText) && patchMissingThinkingBlocks(request)) {
      ctx.audits.push({ rule: "role_normalized", detail: "Injected empty thinking block on assistant tool_use turn after HTTP 400" });
    } else if (retry === 0 && injectedCache && /cache[ _-]?control|prompt[ _-]?cach(?:e|ing)/i.test(errorText)) {
      request = buildAnthropicRequest(ctx.model, ctx.body, ctx.isStream, ctx.upstream, ctx.options, [], false);
      ctx.audits.push({ rule: "prompt_cache_downgraded", detail: "Retried Anthropic request without cache_control after HTTP 400" });
    } else {
      throw new UpstreamError(400, formatUpstreamHttpError(400, errorText), undefined, false);
    }
    response = await post(ctx, url, headers, request);
  }
  await requireOk(response);
  if (!ctx.isStream) {
    const result = await readJson<AnthropicMessage>(response);
    if (!Array.isArray(result.content)) throw new UpstreamError(502, "Upstream response has no content blocks");
    const u = result.usage;
    const usage = u ? anthropicUsage(u.input_tokens, u.output_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens) : undefined;
    if (usage) ctx.onUsage?.(usage);
    let finish = finishReason(result.stop_reason ?? (ctx.options.requireCompleteText ? "" : "end_turn"));
    if (result.stop_reason && finish !== "STOP" && result.content.some(block => block.type === "tool_use")) {
      ctx.audits.push({ rule: "tool_arguments_missing", detail: "Blocked a tool in an unfinished Anthropic response" });
      throw new UpstreamError(502, "Upstream sent a truncated Anthropic tool call");
    }
    if (ctx.options.requireCompleteText && finish === "STOP" && result.stop_reason !== "end_turn" && result.stop_reason !== "stop_sequence") {
      finish = "OTHER";
    }
    return {
      response: frame(result.content.flatMap(block => blockPart(block, ctx) ?? []), finish, usage),
      usage,
    };
  }

  const blocks = new Map<number, { block: AnthropicBlock; json: string; signature: string }>();
  // A closed tool block may still be followed by an error or a truncated message.
  // Keep the entire batch private until the provider confirms a normal stop.
  const tools = new Map<string | number, { block: AnthropicBlock; json: string }>();
  const write = createSseWriter(ctx);
  let input: number | undefined;
  let output: number | undefined;
  let cacheRead: number | undefined;
  let cacheCreate: number | undefined;
  let usage: AdapterResult["usage"];
  let finish: string | undefined;
  stream: for await (const event of events<AnthropicEvent>(response)) {
    const index = event.index ?? 0;
    const delta = event.delta;
    const active = blocks.get(index);
    let part: GenAIPart | undefined;
    switch (event.type) {
      case "message_start":
        input = event.message?.usage?.input_tokens;
        output = event.message?.usage?.output_tokens;
        cacheRead = event.message?.usage?.cache_read_input_tokens;
        cacheCreate = event.message?.usage?.cache_creation_input_tokens;
        usage = anthropicUsage(input, output, cacheRead, cacheCreate);
        if (usage) ctx.onUsage?.(usage);
        break;
      case "content_block_start":
        if (event.content_block) {
          const block = event.content_block;
          if (active?.block.type === "tool_use") throw new UpstreamError(502, "Upstream replaced an unfinished tool block");
          blocks.set(index, { block, json: "", signature: block.signature ?? "" });
          if (block.type !== "tool_use") part = blockPart({ ...block, signature: undefined });
        }
        break;
      case "content_block_delta":
        if (delta?.type === "text_delta" && delta.text) part = { text: delta.text };
        if (delta?.type === "thinking_delta" && delta.thinking) part = { text: delta.thinking, thought: true };
        if (delta?.type === "signature_delta" && active) active.signature += delta.signature ?? "";
        if (delta?.type === "input_json_delta" && typeof delta.partial_json === "string" && delta.partial_json) {
          if (active?.block.type !== "tool_use") throw new UpstreamError(502, "Upstream sent tool arguments without a tool block");
          active.json += delta.partial_json;
          ctx.onStreamProgress?.();
        }
        break;
      case "content_block_stop":
        if (active?.block.type === "tool_use") {
          tools.set(active.block.id ?? index, active);
        } else if (active?.signature) {
          part = { text: "", thought: true, thoughtSignature: active.signature };
        }
        blocks.delete(index);
        break;
      case "message_delta":
        input = event.usage?.input_tokens ?? input;
        output = event.usage?.output_tokens ?? output;
        cacheRead = event.usage?.cache_read_input_tokens ?? cacheRead;
        cacheCreate = event.usage?.cache_creation_input_tokens ?? cacheCreate;
        usage = anthropicUsage(input, output, cacheRead, cacheCreate) ?? usage;
        if (usage) ctx.onUsage?.(usage);
        if (delta?.stop_reason) finish = finishReason(delta.stop_reason);
        else if (usage) await write(frame([], undefined, usage));
        break;
      case "message_stop":
        // A few compatible endpoints omit message_delta for ordinary text.
        // Tool batches still require an explicit normal stop reason.
        if (!tools.size) finish ??= "STOP";
        break stream;
      case "error":
        throw new UpstreamError(502, "Upstream sent an error event");
    }
    if (part) await write(frame([part]));
  }
  if (!finish || [...blocks.values()].some(active => active.block.type === "tool_use") || (tools.size && finish !== "STOP")) {
    if (tools.size || [...blocks.values()].some(active => active.block.type === "tool_use")) {
      ctx.audits.push({ rule: "tool_arguments_missing", detail: "Blocked a tool in an unfinished Anthropic stream" });
    }
    throw new UpstreamError(502, "Upstream Anthropic stream ended before completion");
  }
  const parts: GenAIPart[] = [];
  for (const { block, json } of tools.values()) {
    const args = json ? parseArguments(json, ctx, block.name) : block.input;
    const part = blockPart({ ...block, input: args }, ctx);
    if (!part) throw new UpstreamError(502, "Upstream sent an incomplete tool block");
    parts.push(part);
  }
  await write(frame(parts, finish, usage));
  return { usage };
}
