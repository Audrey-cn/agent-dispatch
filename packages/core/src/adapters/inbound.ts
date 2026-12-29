import { searchTool } from "./search-tools.js";
import { randomUUID } from "node:crypto";
import { isPublicHttpUrl } from "../capabilities/url-context.js";
import { object } from "../config/atomic.js";
import type { GenAIContent, GenAIPart, GenAIRequestBody, GenAIStreamFrame } from "../types.js";
import { imageUrlMime, normalizeImageMime, responsesImageData, UNKNOWN_IMAGE_MIME } from "./image-mime.js";
import { UpstreamError } from "./shared.js";

// Preserve Google's opaque tool metadata when a client echoes it. Never synthesize a model signature.
function signatureFromTool(item: Record<string,unknown>) {
  const extra = item.extra_content as {google?:{thought_signature?:unknown}} | undefined;
  const signature = extra?.google?.thought_signature;
  return typeof signature === "string" && signature ? { thoughtSignature: signature } : {};
}
function signatureForTool(part: GenAIPart) {
  return part.thoughtSignature
    ? { extra_content: { google: { thought_signature: part.thoughtSignature } } } : {};
}

function parseDataUrl(url: string): { mimeType: string; data: string } | undefined {
  const m = /^data:([^;,]+);base64,(.+)$/i.exec(url.trim());
  return m ? { mimeType: normalizeImageMime(m[1]!, m[2]!), data: m[2]! } : undefined;
}

function mediaUrl(value: unknown, mimeType: string): NonNullable<GenAIPart["fileData"]> {
  if (typeof value !== "string" || !isPublicHttpUrl(value)) {
    throw new UpstreamError(400, "Attachment URL must be a public HTTP or HTTPS URL without credentials");
  }
  return { mimeType, fileUri: value };
}

function imageFileUrl(value: unknown): NonNullable<GenAIPart["fileData"]> {
  const file = mediaUrl(value, UNKNOWN_IMAGE_MIME);
  return { ...file, mimeType: imageUrlMime(file.fileUri) };
}

function imagePart(value: unknown): GenAIPart {
  const url = typeof value === "string" ? value : value && typeof value === "object" ? object(value).url : undefined;
  const inline = typeof url === "string" ? parseDataUrl(url) : undefined;
  if (!inline) return { fileData: imageFileUrl(url) };
  if (!inline.mimeType.toLowerCase().startsWith("image/")) throw new UpstreamError(400, "Image attachment requires an image MIME type");
  return { inlineData: inline };
}

function rejectFileId(value: unknown): void {
  if (value !== undefined && value !== null) {
    throw new UpstreamError(400, "Provider-scoped file_id attachments cannot be forwarded. Supply inline data or a public URL");
  }
}

function rejectInstructionMedia(block: Record<string, unknown>): void {
  if (["image", "document", "image_url", "input_image", "input_file", "file", "input_audio"].includes(String(block.type))) {
    throw new UpstreamError(400, "System instructions do not support media attachments");
  }
}

function responsesPart(value: unknown, toolOutput = false): GenAIPart | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new UpstreamError(400, "Invalid Responses attachment block");
  }
  const block = object(value);
  if ((block.type === "input_text" || block.type === "output_text" || block.type === "text") && typeof block.text === "string") {
    return { text: block.text };
  }
  if (block.type === "input_image" || block.type === "image_url") {
    rejectFileId(block.file_id);
    return imagePart(block.image_url);
  }
  if (block.type === "input_file") {
    rejectFileId(block.file_id);
    if (block.file_url !== undefined && block.file_url !== null) {
      // The protocol has no explicit content type for URL files.
      const ref = mediaUrl(block.file_url, "");
      const pathname = new URL(ref.fileUri).pathname.toLowerCase();
      if (pathname.endsWith(".pdf")) return { fileData: { ...ref, mimeType: "application/pdf" } };
      throw new UpstreamError(400, "Unsupported Responses file_url attachment. Supply a PDF URL or a base64 data URL with a MIME type");
    }
    const inline = typeof block.file_data === "string" ? parseDataUrl(block.file_data) : undefined;
    if (inline) return { inlineData: inline };
    throw new UpstreamError(400, "Unsupported Responses file attachment. Supply a base64 data URL with a MIME type");
  }
  if (toolOutput || ["input_audio", "input_video", "audio_url", "video_url"].includes(String(block.type))) {
    throw new UpstreamError(400, "Unsupported Responses attachment or text block");
  }
  return undefined;
}

function anthropicAttachment(block: Record<string, unknown>): GenAIPart {
  if (!block.source || typeof block.source !== "object" || Array.isArray(block.source)) {
    throw new UpstreamError(400, "Invalid Anthropic attachment source");
  }
  const src = object(block.source);
  if (src.type === "file") rejectFileId(src.file_id);
  const image = block.type === "image";
  if (src.type === "url") return { fileData: image ? imageFileUrl(src.url) : mediaUrl(src.url, "application/pdf") };
  if (src.type === "text" && !image && src.media_type === "text/plain" && typeof src.data === "string") {
    return { inlineData: { mimeType: "text/plain", data: Buffer.from(src.data).toString("base64") } };
  }
  if (src.type === "base64" && typeof src.media_type === "string" && typeof src.data === "string" &&
    (image ? /^image\//i.test(src.media_type) : src.media_type === "application/pdf")) {
    return { inlineData: { mimeType: normalizeImageMime(src.media_type, src.data), data: src.data } };
  }
  throw new UpstreamError(400, "Unsupported Anthropic attachment source");
}

function inlineDataUrl(inline: NonNullable<GenAIPart["inlineData"]>): string {
  return `data:${normalizeImageMime(inline.mimeType, inline.data)};base64,${inline.data}`;
}

function imageGenerationItem(inline: NonNullable<GenAIPart["inlineData"]>) {
  return {
    id: `img_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
    type: "image_generation_call" as const,
    status: "completed" as const,
    output_format: inline.mimeType.split("/")[1] || "png",
    result: inline.data,
  };
}

function safeJson(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // Keep raw string fallback.
    }
    return { _raw: raw };
  }
  return {};
}

export function openaiToGenAI(raw: unknown): { model: string; isStream: boolean; body: GenAIRequestBody } {
  const req = object(raw);
  const model = typeof req.model === "string" ? req.model.trim() : "";
  const isStream = req.stream === true;
  const sysParts: GenAIPart[] = [];
  const contents: GenAIContent[] = [];
  const toolNamesById = new Map<string, string>();

  if (Array.isArray(req.messages)) {
    for (const entry of req.messages) {
      const msg = object(entry);
      const role = typeof msg.role === "string" ? msg.role : "user";
      if (role === "system" || role === "developer") {
        if (typeof msg.content === "string" && msg.content) {
          sysParts.push({ text: msg.content });
        } else if (Array.isArray(msg.content)) {
          for (const block of msg.content) {
            const b = object(block);
            rejectInstructionMedia(b);
            if (b.type === "text" && typeof b.text === "string") sysParts.push({ text: b.text });
          }
        }
        continue;
      }

      if (role === "tool") {
        const toolCallId = typeof msg.tool_call_id === "string" ? msg.tool_call_id : undefined;
        const name = (typeof msg.name === "string" && msg.name) || (toolCallId ? toolNamesById.get(toolCallId) : undefined) || "tool";
        const parts = Array.isArray(msg.content) ? msg.content.map(value => {
          const block = object(value);
          if (block.type !== "text" || typeof block.text !== "string") {
            throw new UpstreamError(400, "Chat Completions tool attachments require text content. Use Responses or Messages for media");
          }
          return { text: block.text };
        }) : undefined;
        contents.push({
          role: "user",
          parts: [{ functionResponse: { id: toolCallId, name, response: parts ? "" : msg.content ?? "", ...(parts ? { parts } : {}) } }],
        });
        continue;
      }

      const parts: GenAIPart[] = [];
      if (role === "assistant" && typeof msg.reasoning_content === "string" && msg.reasoning_content) {
        parts.push({ text: msg.reasoning_content, thought: true });
      }
      if (typeof msg.content === "string" && msg.content) {
        parts.push({ text: msg.content });
      } else if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          const b = object(block);
          if (b.type === "text" && typeof b.text === "string") {
            parts.push({ text: b.text });
          } else if (b.type === "image_url") {
            parts.push(imagePart(b.image_url));
          } else if (b.type === "file") {
            const file = b.file && typeof b.file === "object" ? object(b.file) : {};
            rejectFileId(file.file_id);
            const inline = typeof file.file_data === "string" ? parseDataUrl(file.file_data) : undefined;
            if (inline?.mimeType !== "application/pdf") throw new UpstreamError(400, "Chat file attachments require an inline PDF data URL");
            parts.push({ inlineData: inline });
          } else if (b.type === "input_audio" || b.type === "video_url") {
            throw new UpstreamError(400, "Unsupported Chat Completions attachment type");
          }
        }
      }
      if (role === "assistant" && Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          const call = object(tc);
          const fn = object(call.function);
          if (typeof fn.name === "string") {
            const callId = typeof call.id === "string" ? call.id : undefined;
            if (callId) toolNamesById.set(callId, fn.name);
            parts.push({
              ...signatureFromTool(call),
              functionCall: {
                id: callId,
                name: fn.name,
                args: safeJson(fn.arguments),
              },
            });
          }
        }
      }
      if (parts.length) {
        contents.push({ role: role === "assistant" ? "model" : "user", parts });
      }
    }
  }

  const tools: GenAIRequestBody["tools"] = Array.isArray(req.tools)
    ? [{
        functionDeclarations: req.tools.flatMap(entry => {
          const t = object(entry);
          const fn = t.type === "function" ? object(t.function) : t;
          if (typeof fn.name !== "string") return [];
          return [{
            name: fn.name,
            description: typeof fn.description === "string" ? fn.description : undefined,
            parameters: fn.parameters && typeof fn.parameters === "object" && !Array.isArray(fn.parameters) ? fn.parameters as Record<string, unknown> : undefined,
          }];
        }),
      }].filter(g => g.functionDeclarations.length > 0)
    : [];
  if (req.web_search_options && typeof req.web_search_options === "object") {
    tools.push(searchTool("openai", object(req.web_search_options), req.tool_choice, req.tools));
  }

  const maxOut = typeof req.max_completion_tokens === "number"
    ? req.max_completion_tokens
    : typeof req.max_tokens === "number" ? req.max_tokens : undefined;
  const generationConfig: GenAIRequestBody["generationConfig"] = {};
  if (maxOut && maxOut > 0) generationConfig.maxOutputTokens = maxOut;
  if (typeof req.temperature === "number") generationConfig.temperature = req.temperature;
  if (typeof req.top_p === "number") generationConfig.topP = req.top_p;
  if (typeof req.stop === "string") generationConfig.stopSequences = [req.stop];
  else if (Array.isArray(req.stop)) generationConfig.stopSequences = req.stop.filter((s): s is string => typeof s === "string");
  if (typeof req.reasoning_effort === "string") {
    generationConfig.thinkingConfig = { thinkingLevel: req.reasoning_effort };
  }
  if (req.response_format && typeof req.response_format === "object") {
    const rf = object(req.response_format);
    if (rf.type === "json_object") {
      generationConfig.responseMimeType = "application/json";
    } else if (rf.type === "json_schema") {
      generationConfig.responseMimeType = "application/json";
      const js = object(rf.json_schema);
      if (js.schema && typeof js.schema === "object" && !Array.isArray(js.schema)) {
        generationConfig.responseSchema = js.schema as Record<string, unknown>;
      }
    }
  }

  let toolConfig: GenAIRequestBody["toolConfig"];
  if (req.tool_choice === "none") {
    toolConfig = { functionCallingConfig: { mode: "NONE" } };
  } else if (req.tool_choice === "auto") {
    toolConfig = { functionCallingConfig: { mode: "AUTO" } };
  } else if (req.tool_choice === "required") {
    toolConfig = { functionCallingConfig: { mode: "ANY" } };
  } else if (req.tool_choice && typeof req.tool_choice === "object") {
    const tc = object(req.tool_choice);
    const fnName = typeof tc.name === "string"
      ? tc.name
      : (tc.function && typeof tc.function === "object" && typeof object(tc.function).name === "string"
        ? object(tc.function).name as string
        : undefined);
    if (fnName) toolConfig = { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [fnName] } };
  }

  return {
    model,
    isStream,
    body: {
      ...(sysParts.length ? { systemInstruction: { parts: sysParts } } : {}),
      contents,
      ...(tools?.length ? { tools } : {}),
      ...(toolConfig ? { toolConfig } : {}),
      ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
    },
  };
}

export function anthropicToGenAI(raw: unknown): { model: string; isStream: boolean; body: GenAIRequestBody } {
  const req = object(raw);
  const model = typeof req.model === "string" ? req.model.trim() : "";
  const isStream = req.stream === true;
  const sysParts: GenAIPart[] = [];
  if (typeof req.system === "string" && req.system) {
    sysParts.push({ text: req.system });
  } else if (Array.isArray(req.system)) {
    for (const block of req.system) {
      const b = object(block);
      rejectInstructionMedia(b);
      if (b.type === "text" && typeof b.text === "string") sysParts.push({ text: b.text });
    }
  }

  const contents: GenAIContent[] = [];
  const toolNamesById = new Map<string, string>();
  if (Array.isArray(req.messages)) {
    for (const entry of req.messages) {
      const msg = object(entry);
      const role = msg.role === "assistant" ? "model" : "user";
      const parts: GenAIPart[] = [];
      if (typeof msg.content === "string" && msg.content) {
        parts.push({ text: msg.content });
      } else if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          const b = object(block);
          if (b.type === "text" && typeof b.text === "string") {
            parts.push({ text: b.text });
          } else if (b.type === "thinking" && typeof b.thinking === "string") {
            parts.push({
              text: b.thinking,
              thought: true,
              ...(typeof b.signature === "string" ? { thoughtSignature: b.signature } : {}),
            });
          } else if (b.type === "image" || b.type === "document") {
            parts.push(anthropicAttachment(b));
          } else if (b.type === "tool_use" && typeof b.name === "string") {
            const callId = typeof b.id === "string" ? b.id : undefined;
            if (callId) toolNamesById.set(callId, b.name);
            parts.push({
              functionCall: {
                id: callId,
                name: b.name,
                args: safeJson(b.input),
              },
            });
          } else if (b.type === "tool_result") {
            const toolId = typeof b.tool_use_id === "string" ? b.tool_use_id : undefined;
            const resolvedName = (toolId ? toolNamesById.get(toolId) : undefined) || "tool";
            const attachments: GenAIPart[] = [];
            let textResp = "";
            if (typeof b.content === "string") textResp = b.content;
            else if (Array.isArray(b.content)) {
              for (const sub of b.content) {
                const s = object(sub);
                if (s.type === "text" && typeof s.text === "string") attachments.push({ text: s.text });
                else if (s.type === "image" || s.type === "document") attachments.push(anthropicAttachment(s));
                else throw new UpstreamError(400, "Unsupported Anthropic tool result attachment or text block");
              }
            }
            parts.push({
              functionResponse: {
                id: toolId,
                name: resolvedName,
                response: b.is_error === true ? { is_error: true, error: textResp } : textResp,
                ...(attachments.length ? { parts: attachments } : {}),
              },
            });
          }
        }
      }
      if (parts.length) contents.push({ role, parts });
    }
  }

  let nativeSearch: ReturnType<typeof searchTool> | undefined;
  const fnDecls = Array.isArray(req.tools)
    ? req.tools.flatMap(entry => {
        const t = object(entry);
        const typeStr = typeof t.type === "string" ? t.type : "";
        if (/^web_search(?:_preview)?(?:_\d{8})?$/.test(typeStr)) {
          if (nativeSearch) throw new UpstreamError(400, "Multiple native search declarations are ambiguous");
          nativeSearch = searchTool("anthropic", t, req.tool_choice, req.tools);
          return [];
        }
        if (typeof t.name !== "string") return [];
        return [{
          name: t.name,
          description: typeof t.description === "string" ? t.description : undefined,
          parameters: t.input_schema && typeof t.input_schema === "object" && !Array.isArray(t.input_schema) ? t.input_schema as Record<string, unknown> : undefined,
        }];
      })
    : [];
  const tools: GenAIRequestBody["tools"] = [
    ...(fnDecls.length ? [{ functionDeclarations: fnDecls }] : []),
    ...(nativeSearch ? [nativeSearch] : []),
  ];

  const generationConfig: GenAIRequestBody["generationConfig"] = {};
  if (typeof req.max_tokens === "number" && req.max_tokens > 0) generationConfig.maxOutputTokens = req.max_tokens;
  if (typeof req.temperature === "number") generationConfig.temperature = req.temperature;
  if (typeof req.top_p === "number") generationConfig.topP = req.top_p;
  if (typeof req.top_k === "number") generationConfig.topK = req.top_k;
  if (Array.isArray(req.stop_sequences)) {
    generationConfig.stopSequences = req.stop_sequences.filter((s): s is string => typeof s === "string");
  }
  const oc = req.output_config && typeof req.output_config === "object" ? object(req.output_config) : undefined;
  const outputEffort = typeof oc?.effort === "string" && oc.effort.trim() ? oc.effort.trim().toLowerCase() : undefined;
  if (req.thinking && typeof req.thinking === "object") {
    const th = object(req.thinking);
    if (th.type === "adaptive") {
      generationConfig.thinkingConfig = {
        thinkingMode: "adaptive",
        includeThoughts: true,
        ...(outputEffort ? { thinkingLevel: outputEffort } : {}),
      };
    } else if (th.type === "disabled") {
      generationConfig.thinkingConfig = { thinkingMode: "disabled" };
    } else if (typeof th.budget_tokens === "number" && th.budget_tokens > 0) {
      generationConfig.thinkingConfig = {
        thinkingBudget: th.budget_tokens,
        includeThoughts: true,
        ...(outputEffort ? { thinkingLevel: outputEffort } : {}),
      };
    }
  } else if (outputEffort) {
    generationConfig.thinkingConfig = { thinkingMode: "adaptive", thinkingLevel: outputEffort };
  }

  let toolConfig: GenAIRequestBody["toolConfig"];
  if (req.tool_choice && typeof req.tool_choice === "object") {
    const tc = object(req.tool_choice);
    if (tc.type === "none") toolConfig = { functionCallingConfig: { mode: "NONE" } };
    else if (tc.type === "auto") toolConfig = { functionCallingConfig: { mode: "AUTO" } };
    else if (tc.type === "any") toolConfig = { functionCallingConfig: { mode: "ANY" } };
    else if (tc.type === "tool" && typeof tc.name === "string" && tc.name) {
      toolConfig = { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [tc.name] } };
    }
  }

  return {
    model,
    isStream,
    body: {
      ...(sysParts.length ? { systemInstruction: { parts: sysParts } } : {}),
      contents,
      ...(tools?.length ? { tools } : {}),
      ...(toolConfig ? { toolConfig } : {}),
      ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
    },
  };
}

function mapFinishToOpenAI(reason?: string, hasTools = false): string {
  if (hasTools) return "tool_calls";
  if (reason === "MAX_TOKENS") return "length";
  if (reason === "SAFETY") return "content_filter";
  return "stop";
}

function mapFinishToAnthropic(reason?: string, hasTools = false): string {
  if (hasTools) return "tool_use";
  if (reason === "MAX_TOKENS") return "max_tokens";
  return "end_turn";
}

export function genAIFrameToOpenAIChat(frame: GenAIStreamFrame, model: string, id = `chatcmpl-${randomUUID()}`) {
  const parts = frame.candidates?.[0]?.content?.parts ?? [];
  const text = parts.filter(p => !p.thought && typeof p.text === "string").map(p => p.text!).join("");
  const reasoning = parts.filter(p => p.thought && typeof p.text === "string").map(p => p.text!).join("");
  const images = parts.filter(p => p.inlineData).map(p => ({
    type: "image_url" as const,
    image_url: { url: inlineDataUrl(p.inlineData!) },
  }));
  const toolCalls = parts.filter(p => p.functionCall).map((p, idx) => ({
    id: p.functionCall!.id || `call_${idx}_${randomUUID().slice(0, 8)}`,
    type: "function",
    ...signatureForTool(p),
    function: { name: p.functionCall!.name, arguments: JSON.stringify(p.functionCall!.args ?? {}) },
  }));
  const usage = frame.usageMetadata;
  return {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{
      index: 0,
      message: {
        role: "assistant",
        content: images.length
          ? [...(text ? [{ type: "text", text }] : []), ...images]
          : text || (toolCalls.length ? null : ""),
        ...(reasoning ? { reasoning_content: reasoning } : {}),
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      },
      finish_reason: mapFinishToOpenAI(frame.candidates?.[0]?.finishReason, toolCalls.length > 0),
    }],
    ...(usage ? {
      usage: {
        prompt_tokens: usage.promptTokenCount,
        completion_tokens: usage.candidatesTokenCount,
        total_tokens: usage.totalTokenCount,
        ...(usage.cachedContentTokenCount ? { prompt_tokens_details: { cached_tokens: usage.cachedContentTokenCount } } : {}),
      },
    } : {}),
  };
}

export function genAIFrameToAnthropicMessage(frame: GenAIStreamFrame, model: string, id = `msg_${randomUUID().replace(/-/g, "").slice(0, 24)}`) {
  const parts = frame.candidates?.[0]?.content?.parts ?? [];
  const content: Array<Record<string, unknown>> = [];
  let hasTools = false;
  for (const p of parts) {
    if (p.thought && p.text) {
      content.push({ type: "thinking", thinking: p.text, ...(p.thoughtSignature ? { signature: p.thoughtSignature } : {}) });
    } else if (p.text) {
      content.push({ type: "text", text: p.text });
    } else if (p.functionCall) {
      hasTools = true;
      content.push({
        type: "tool_use",
        id: p.functionCall.id || `toolu_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
        name: p.functionCall.name,
        input: p.functionCall.args ?? {},
      });
    } else if (p.inlineData) {
      content.push({
        type: "image",
        source: { type: "base64", media_type: p.inlineData.mimeType, data: p.inlineData.data },
      });
    }
  }
  const usage = frame.usageMetadata;
  const cacheRead = usage?.cachedContentTokenCount ?? 0;
  const cacheCreate = usage?.cacheCreationInputTokenCount ?? 0;
  return {
    id,
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: mapFinishToAnthropic(frame.candidates?.[0]?.finishReason, hasTools),
    stop_sequence: null,
    usage: {
      input_tokens: Math.max(0, (usage?.promptTokenCount ?? 0) - cacheRead - cacheCreate),
      output_tokens: usage?.candidatesTokenCount ?? 0,
      ...(cacheCreate > 0 ? { cache_creation_input_tokens: cacheCreate } : {}),
      ...(cacheRead > 0 ? { cache_read_input_tokens: cacheRead } : {}),
    },
  };
}

function createGenAISseFrameParser() {
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  const parseLines = (lines: string[]): GenAIStreamFrame[] => {
    const out: GenAIStreamFrame[] = [];
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        out.push(JSON.parse(payload) as GenAIStreamFrame);
      } catch {
        // Ignore malformed non-JSON SSE line.
      }
    }
    return out;
  };

  return {
    push(chunk: string | Uint8Array): GenAIStreamFrame[] {
      const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      buffer += text;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      return parseLines(lines);
    },
    flush(): GenAIStreamFrame[] {
      buffer += decoder.decode();
      if (!buffer.trim()) {
        buffer = "";
        return [];
      }
      const lines = buffer.split(/\r?\n/);
      buffer = "";
      return parseLines(lines);
    },
  };
}

export function createOpenAISseTranslator(model: string) {
  const id = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const parser = createGenAISseFrameParser();
  let sentRole = false;
  let toolIndex = 0;
  let hasTools = false;

  const translateFrames = (frames: GenAIStreamFrame[]): string[] => {
    const out: string[] = [];
    for (const frame of frames) {
      const cand = frame.candidates?.[0];
      const parts = cand?.content?.parts ?? [];
      for (const p of parts) {
        const delta: Record<string, unknown> = sentRole ? {} : { role: "assistant" };
        sentRole = true;
        if (p.thought && p.text) delta.reasoning_content = p.text;
        else if (p.text) delta.content = p.text;
        else if (p.functionCall) {
          hasTools = true;
          delta.tool_calls = [{
            index: toolIndex++,
            id: p.functionCall.id || `call_${toolIndex}_${randomUUID().slice(0, 8)}`,
            type: "function",
            ...signatureForTool(p),
            function: { name: p.functionCall.name, arguments: JSON.stringify(p.functionCall.args ?? {}) },
          }];
        } else if (p.inlineData) {
          delta.content = [{ type: "image_url", image_url: { url: inlineDataUrl(p.inlineData) } }];
        } else continue;
        out.push("data: " + JSON.stringify({
          id, object: "chat.completion.chunk", created, model,
          choices: [{ index: 0, delta, finish_reason: null }],
        }) + "\n\n");
      }
      if (cand?.finishReason || frame.usageMetadata) {
        const usage = frame.usageMetadata;
        out.push("data: " + JSON.stringify({
          id, object: "chat.completion.chunk", created, model,
          choices: cand?.finishReason ? [{ index: 0, delta: {}, finish_reason: mapFinishToOpenAI(cand.finishReason, hasTools) }] : [],
          ...(usage ? {
            usage: {
              prompt_tokens: usage.promptTokenCount,
              completion_tokens: usage.candidatesTokenCount,
              total_tokens: usage.totalTokenCount,
              ...(usage.cachedContentTokenCount ? { prompt_tokens_details: { cached_tokens: usage.cachedContentTokenCount } } : {}),
            },
          } : {}),
        }) + "\n\n");
      }
    }
    return out;
  };

  return {
    transform(chunk: string | Uint8Array): string[] {
      return translateFrames(parser.push(chunk));
    },
    finish(): string[] {
      return [...translateFrames(parser.flush()), "data: [DONE]\n\n"];
    },
    error(status: number, message: string, retryAfter?: number): string[] {
      const type = status === 400 ? "invalid_request_error"
        : status === 401 ? "authentication_error"
        : status === 429 ? "rate_limit_error"
        : "api_error";
      return [
        "data: " + JSON.stringify({
          error: { message, type, code: String(status), ...(retryAfter !== undefined ? { retryAfter } : {}) },
        }) + "\n\n",
        "data: [DONE]\n\n",
      ];
    },
  };
}

export function createAnthropicSseTranslator(model: string) {
  const id = `msg_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const parser = createGenAISseFrameParser();
  let started = false;
  let blockIndex = -1;
  let activeType: "text" | "thinking" | null = null;
  let hasTools = false;
  let stopReason = "end_turn";
  let lastUsage: GenAIStreamFrame["usageMetadata"];

  const emit = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  const closeActive = (out: string[]) => {
    if (activeType !== null) {
      out.push(emit("content_block_stop", { type: "content_block_stop", index: blockIndex }));
      activeType = null;
    }
  };
  const ensureStart = (out: string[]) => {
    if (started) return;
    started = true;
    out.push(emit("message_start", {
      type: "message_start",
      message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } },
    }));
  };

  const translateFrames = (frames: GenAIStreamFrame[]): string[] => {
    const out: string[] = [];
    for (const frame of frames) {
      const cand = frame.candidates?.[0];
      if (frame.usageMetadata) lastUsage = frame.usageMetadata;
      if (cand?.finishReason) stopReason = mapFinishToAnthropic(cand.finishReason, hasTools);
      for (const p of cand?.content?.parts ?? []) {
        ensureStart(out);
        if (p.thought && (p.text || p.thoughtSignature)) {
          if (activeType !== "thinking") {
            closeActive(out);
            blockIndex++;
            activeType = "thinking";
            out.push(emit("content_block_start", { type: "content_block_start", index: blockIndex, content_block: { type: "thinking", thinking: "" } }));
          }
          if (p.text) {
            out.push(emit("content_block_delta", { type: "content_block_delta", index: blockIndex, delta: { type: "thinking_delta", thinking: p.text } }));
          }
          if (p.thoughtSignature) {
            out.push(emit("content_block_delta", { type: "content_block_delta", index: blockIndex, delta: { type: "signature_delta", signature: p.thoughtSignature } }));
          }
        } else if (p.text) {
          if (activeType !== "text") {
            closeActive(out);
            blockIndex++;
            activeType = "text";
            out.push(emit("content_block_start", { type: "content_block_start", index: blockIndex, content_block: { type: "text", text: "" } }));
          }
          out.push(emit("content_block_delta", { type: "content_block_delta", index: blockIndex, delta: { type: "text_delta", text: p.text } }));
        } else if (p.functionCall) {
          closeActive(out);
          hasTools = true;
          blockIndex++;
          const toolId = p.functionCall.id || `toolu_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
          out.push(emit("content_block_start", { type: "content_block_start", index: blockIndex, content_block: { type: "tool_use", id: toolId, name: p.functionCall.name, input: {} } }));
          out.push(emit("content_block_delta", { type: "content_block_delta", index: blockIndex, delta: { type: "input_json_delta", partial_json: JSON.stringify(p.functionCall.args ?? {}) } }));
          out.push(emit("content_block_stop", { type: "content_block_stop", index: blockIndex }));
        } else if (p.inlineData) {
          closeActive(out);
          blockIndex++;
          out.push(emit("content_block_start", { type: "content_block_start", index: blockIndex, content_block: {
            type: "image", source: { type: "base64", media_type: p.inlineData.mimeType, data: p.inlineData.data },
          } }));
          out.push(emit("content_block_stop", { type: "content_block_stop", index: blockIndex }));
        }
      }
    }
    return out;
  };

  return {
    transform(chunk: string | Uint8Array): string[] {
      return translateFrames(parser.push(chunk));
    },
    finish(): string[] {
      const out = translateFrames(parser.flush());
      ensureStart(out);
      closeActive(out);
      const cacheRead = lastUsage?.cachedContentTokenCount ?? 0;
      const cacheCreate = lastUsage?.cacheCreationInputTokenCount ?? 0;
      out.push(emit("message_delta", {
        type: "message_delta",
        delta: { stop_reason: hasTools ? "tool_use" : stopReason, stop_sequence: null },
        usage: {
          input_tokens: Math.max(0, (lastUsage?.promptTokenCount ?? 0) - cacheRead - cacheCreate),
          output_tokens: lastUsage?.candidatesTokenCount ?? 0,
          ...(cacheCreate > 0 ? { cache_creation_input_tokens: cacheCreate } : {}),
          ...(cacheRead > 0 ? { cache_read_input_tokens: cacheRead } : {}),
        },
      }));
      out.push(emit("message_stop", { type: "message_stop" }));
      return out;
    },
    error(status: number, message: string, retryAfter?: number): string[] {
      const out: string[] = [];
      ensureStart(out);
      closeActive(out);
      const type = status === 400 ? "invalid_request_error"
        : status === 401 ? "authentication_error"
        : status === 403 ? "permission_error"
        : status === 404 ? "not_found_error"
        : status === 429 ? "rate_limit_error"
        : "api_error";
      out.push(emit("error", {
        type: "error",
        error: { type, message, ...(retryAfter !== undefined ? { retryAfter } : {}) },
      }));
      out.push(emit("message_stop", { type: "message_stop" }));
      return out;
    },
  };
}

// ---------------------------------------------------------------------------
// OpenAI Responses API Inbound (POST /v1/responses — Codex Desktop / CLI)
// ---------------------------------------------------------------------------

export function openaiResponsesToGenAI(raw: unknown): { model: string; isStream: boolean; body: GenAIRequestBody } {
  const req = object(raw);
  const model = typeof req.model === "string" ? req.model.trim() : "";
  const isStream = req.stream === true;
  const sysParts: GenAIPart[] = [];
  if (typeof req.instructions === "string" && req.instructions.trim()) {
    sysParts.push({ text: req.instructions });
  }

  const contents: GenAIContent[] = [];
  const toolNamesById = new Map<string, string>();
  const pushContentParts = (role: "user" | "model", content: unknown) => {
    const parts: GenAIPart[] = [];
    if (typeof content === "string" && content) {
      parts.push({ text: content });
    } else if (Array.isArray(content)) {
      for (const item of content) {
        const part = responsesPart(item);
        if (part) parts.push(part);
      }
    }
    if (parts.length) contents.push({ role, parts });
  };

  if (typeof req.input === "string") {
    if (req.input) contents.push({ role: "user", parts: [{ text: req.input }] });
  } else if (Array.isArray(req.input)) {
    for (const entry of req.input) {
      if (typeof entry === "string") {
        if (entry) contents.push({ role: "user", parts: [{ text: entry }] });
        continue;
      }
      const item = object(entry);
      if (item.type === "image_generation_call") {
        const inlineData = responsesImageData(item.result, item.output_format);
        if (inlineData && (item.status === undefined || item.status === "completed")) {
          contents.push({ role: "model", parts: [{ inlineData }] });
        }
        continue;
      }
      if (item.type === "function_call" && typeof item.name === "string") {
        const callId = typeof item.call_id === "string" ? item.call_id : (typeof item.id === "string" ? item.id : undefined);
        if (callId) toolNamesById.set(callId, item.name);
        const call = { ...signatureFromTool(item), functionCall: { id: callId, name: item.name, args: safeJson(item.arguments) } };
        const previous = contents.at(-1);
        if (previous?.role === "model") previous.parts.push(call);
        else contents.push({ role: "model", parts: [call] });
        continue;
      }
      if (item.type === "function_call_output") {
        const callId = typeof item.call_id === "string" ? item.call_id : undefined;
        const name = (callId ? toolNamesById.get(callId) : undefined) || "tool";
        const attachments = Array.isArray(item.output) ? item.output.flatMap(value => {
          const part = responsesPart(value, true);
          return part ? [part] : [];
        }) : undefined;
        contents.push({
          role: "user",
          parts: [{ functionResponse: {
            id: callId, name, response: attachments ? "" : item.output ?? "",
            ...(attachments?.length ? { parts: attachments } : {}),
          } }],
        });
        continue;
      }
      const role = typeof item.role === "string" ? item.role : "user";
      if (role === "system" || role === "developer") {
        if (typeof item.content === "string" && item.content) sysParts.push({ text: item.content });
        else if (Array.isArray(item.content)) {
          for (const sub of item.content) {
            const s = object(sub);
            rejectInstructionMedia(s);
            if (typeof s.text === "string") sysParts.push({ text: s.text });
          }
        }
        continue;
      }
      pushContentParts(role === "assistant" ? "model" : "user", item.content);
    }
  }

  let nativeSearch: ReturnType<typeof searchTool> | undefined;
  const fnDecls = Array.isArray(req.tools)
    ? req.tools.flatMap(entry => {
        const t = object(entry);
        const typeStr = typeof t.type === "string" ? t.type : "";
        if (/^web_search(?:_preview)?(?:_\d{8})?$/.test(typeStr)) {
          if (nativeSearch) throw new UpstreamError(400, "Multiple native search declarations are ambiguous");
          nativeSearch = searchTool("openai-responses", t, req.tool_choice, req.tools);
          return [];
        }
        if (typeof t.name !== "string") return [];
        return [{
          name: t.name,
          description: typeof t.description === "string" ? t.description : undefined,
          parameters: t.parameters && typeof t.parameters === "object" && !Array.isArray(t.parameters) ? t.parameters as Record<string, unknown> : undefined,
        }];
      })
    : [];
  const tools: GenAIRequestBody["tools"] = [
    ...(fnDecls.length ? [{ functionDeclarations: fnDecls }] : []),
    ...(nativeSearch ? [nativeSearch] : []),
  ];

  const generationConfig: GenAIRequestBody["generationConfig"] = {};
  if (typeof req.max_output_tokens === "number" && req.max_output_tokens > 0) {
    generationConfig.maxOutputTokens = req.max_output_tokens;
  }
  if (typeof req.temperature === "number") generationConfig.temperature = req.temperature;
  if (typeof req.top_p === "number") generationConfig.topP = req.top_p;
  if (req.reasoning && typeof req.reasoning === "object") {
    const r = object(req.reasoning);
    if (typeof r.effort === "string") generationConfig.thinkingConfig = { thinkingLevel: r.effort };
  }
  if (req.text && typeof req.text === "object") {
    const fmt = object(object(req.text).format);
    if (fmt.type === "json_object") {
      generationConfig.responseMimeType = "application/json";
    } else if (fmt.type === "json_schema") {
      generationConfig.responseMimeType = "application/json";
      if (fmt.schema && typeof fmt.schema === "object" && !Array.isArray(fmt.schema)) {
        generationConfig.responseSchema = fmt.schema as Record<string, unknown>;
      }
    }
  }

  let toolConfig: GenAIRequestBody["toolConfig"];
  if (req.tool_choice === "none") toolConfig = { functionCallingConfig: { mode: "NONE" } };
  else if (req.tool_choice === "auto") toolConfig = { functionCallingConfig: { mode: "AUTO" } };
  else if (req.tool_choice === "required") toolConfig = { functionCallingConfig: { mode: "ANY" } };
  else if (req.tool_choice && typeof req.tool_choice === "object") {
    const tc = object(req.tool_choice);
    if (typeof tc.name === "string" && tc.name) {
      toolConfig = { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [tc.name] } };
    }
  }

  return {
    model,
    isStream,
    body: {
      ...(sysParts.length ? { systemInstruction: { parts: sysParts } } : {}),
      contents,
      ...(tools.length ? { tools } : {}),
      ...(toolConfig ? { toolConfig } : {}),
      ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
    },
  };
}

export function genAIFrameToOpenAIResponses(frame: GenAIStreamFrame, model: string, id = `resp_${randomUUID().replace(/-/g, "").slice(0, 24)}`) {
  const parts = frame.candidates?.[0]?.content?.parts ?? [];
  const text = parts.filter(p => !p.thought && typeof p.text === "string").map(p => p.text!).join("");
  const output: Array<Record<string, unknown>> = [];
  if (text) {
    output.push({
      id: `msg_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
      type: "message",
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text, annotations: [] }],
    });
  }
  for (const p of parts) {
    if (!p.functionCall) continue;
    const callId = p.functionCall.id || `call_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    output.push({
      id: `fc_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
      type: "function_call",
      status: "completed",
      call_id: callId,
      ...signatureForTool(p),
      name: p.functionCall.name,
      arguments: JSON.stringify(p.functionCall.args ?? {}),
    });
  }
  for (const p of parts) {
    if (p.inlineData) output.push(imageGenerationItem(p.inlineData));
  }
  const usage = frame.usageMetadata;
  return {
    id,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: frame.candidates?.[0]?.finishReason === "MAX_TOKENS" ? "incomplete" : "completed",
    model,
    output,
    output_text: text,
    usage: usage ? {
      input_tokens: usage.promptTokenCount,
      output_tokens: usage.candidatesTokenCount,
      total_tokens: usage.totalTokenCount,
      ...(usage.cachedContentTokenCount ? { input_tokens_details: { cached_tokens: usage.cachedContentTokenCount } } : {}),
      ...(usage.thoughtsTokenCount ? { output_tokens_details: { reasoning_tokens: usage.thoughtsTokenCount } } : {}),
    } : undefined,
  };
}

export function createOpenAIResponsesSseTranslator(model: string) {
  const respId = `resp_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const created = Math.floor(Date.now() / 1000);
  const parser = createGenAISseFrameParser();
  const output: Array<Record<string, unknown>> = [];
  let message: { id: string; text: string } | undefined;
  let sequence = 0;
  let finished = false;
  let fullText = "";
  let lastUsage: GenAIStreamFrame["usageMetadata"];
  let finishReason: string | undefined;

  const emit = (type: string, data: Record<string, unknown>) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...data })}\n\n`;
  const ensureStart = (out: string[]) => {
    if (sequence) return;
    const response = { id: respId, object: "response", created_at: created, status: "in_progress", model, output: [] };
    out.push(emit("response.created", { response }), emit("response.in_progress", { response }));
  };

  // Codex tracks one active item. Close its text part before any subsequent
  // tool call, and keep the final output array in the same order as the stream.
  const textPart = (text: string) => ({ type: "output_text", text, annotations: [], logprobs: [] });
  const textRef = (id: string) => ({ item_id: id, output_index: output.length, content_index: 0 });
  const endMessage = (out: string[], incomplete = false) => {
    if (!message) return;
    const { id, text } = message;
    const ref = textRef(id);
    const part = textPart(text);
    const item = { id, type: "message", role: "assistant", status: incomplete ? "incomplete" : "completed", content: [part] };
    out.push(emit("response.output_text.done", { ...ref, text, logprobs: [] }));
    out.push(emit("response.content_part.done", { ...ref, part }));
    out.push(emit("response.output_item.done", { output_index: output.length, item }));
    output.push(item);
    message = undefined;
  };

  const translateFrames = (frames: GenAIStreamFrame[]): string[] => {
    const out: string[] = [];
    for (const frame of frames) {
      if (frame.usageMetadata) lastUsage = frame.usageMetadata;
      const cand = frame.candidates?.[0];
      if (cand?.finishReason) finishReason = cand.finishReason;
      for (const p of cand?.content?.parts ?? []) {
        ensureStart(out);
        if (!p.thought && p.text) {
          if (!message) {
            const id = `msg_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
            message = { id, text: "" };
            out.push(emit("response.output_item.added", {
              output_index: output.length, item: { id, type: "message", status: "in_progress", role: "assistant", content: [] },
            }));
            out.push(emit("response.content_part.added", { ...textRef(id), part: textPart("") }));
          }
          fullText += p.text;
          message.text += p.text;
          out.push(emit("response.output_text.delta", { ...textRef(message.id), delta: p.text, logprobs: [] }));
        } else if (p.functionCall) {
          endMessage(out);
          const id = `fc_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
          const callId = p.functionCall.id || `call_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
          const args = JSON.stringify(p.functionCall.args ?? {});
          const item = { id, type: "function_call", status: "completed", call_id: callId, ...signatureForTool(p), name: p.functionCall.name, arguments: args };
          const ref = { item_id: id, output_index: output.length };
          out.push(emit("response.output_item.added", { output_index: output.length, item: { ...item, status: "in_progress", arguments: "" } }));
          out.push(emit("response.function_call_arguments.delta", { ...ref, delta: args }));
          out.push(emit("response.function_call_arguments.done", { ...ref, arguments: args }));
          out.push(emit("response.output_item.done", { output_index: output.length, item }));
          output.push(item);
        } else if (p.inlineData) {
          endMessage(out);
          const item = imageGenerationItem(p.inlineData);
          out.push(emit("response.output_item.added", { output_index: output.length, item: {
            id: item.id, type: item.type, status: "in_progress", output_format: item.output_format,
          } }));
          out.push(emit("response.output_item.done", { output_index: output.length, item }));
          output.push(item);
        }
      }
    }
    return out;
  };

  return {
    transform(chunk: string | Uint8Array): string[] {
      return finished ? [] : translateFrames(parser.push(chunk));
    },
    finish(): string[] {
      if (finished) return [];
      finished = true;
      const out = translateFrames(parser.flush());
      ensureStart(out);
      const incomplete = finishReason === "MAX_TOKENS";
      endMessage(out, incomplete);
      out.push(emit(incomplete ? "response.incomplete" : "response.completed", {
        response: {
          id: respId,
          object: "response",
          created_at: created,
          status: incomplete ? "incomplete" : "completed",
          ...(incomplete ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
          model,
          output,
          output_text: fullText,
          usage: lastUsage ? {
            input_tokens: lastUsage.promptTokenCount,
            output_tokens: lastUsage.candidatesTokenCount,
            total_tokens: lastUsage.totalTokenCount,
            input_tokens_details: { cached_tokens: lastUsage.cachedContentTokenCount ?? 0 },
            output_tokens_details: { reasoning_tokens: lastUsage.thoughtsTokenCount ?? 0 },
          } : undefined,
        },
      }));
      return out;
    },
    error(status: number, message: string, retryAfter?: number): string[] {
      if (finished) return [];
      finished = true;
      const out = translateFrames(parser.flush());
      ensureStart(out);
      endMessage(out, true);
      out.push(emit("response.failed", {
        response: {
          id: respId,
          object: "response",
          created_at: created,
          status: "failed",
          model,
          output,
          output_text: fullText,
          error: { code: String(status), message, ...(retryAfter !== undefined ? { retryAfter } : {}) },
        },
      }));
      return out;
    },
  };
}
