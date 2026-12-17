import { AsyncLocalStorage } from "node:async_hooks";
import type { IncomingMessage, ServerResponse } from "node:http";
import { UpstreamError } from "../adapters/index.js";
import { normalizeImageMime } from "../adapters/image-mime.js";
import { object } from "../config/atomic.js";
import { isUpstreamProtocol, validateUpstreamUrl } from "../router/store.js";
import { DEFAULT_SANITIZER_FLAGS, type GenAIRequestBody, type UpstreamProfile } from "../types.js";

export const HOST = "127.0.0.1";
export const MAX_BODY_BYTES = 32 * 1024 * 1024;

// Imports and verification can await I/O before committing. Keep the receipt
// local to that mutation, without adding UI metadata to saved routes or exports.
export const adminWrite = new AsyncLocalStorage<{ changed: boolean }>();

export function json(res: ServerResponse, status: number, body: unknown): void {
  if (status === 200 && adminWrite.getStore()?.changed) res.setHeader("x-dispatch-antigravity-changed", "1");
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

export function sse(res: ServerResponse): void {
  res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform" });
}

export function header(req: IncomingMessage, key: string): string | undefined {
  const value = req.headers[key];
  return typeof value === "string" ? value : undefined;
}

export async function readBody(req: IncomingMessage, limit = MAX_BODY_BYTES): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) {
      req.resume();
      throw new UpstreamError(413, "Request body too large");
    }
    chunks.push(buffer);
  }
  try { return size ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}; }
  catch { throw new UpstreamError(400, "Invalid JSON request body"); }
}

export function genaiBody(value: unknown): GenAIRequestBody {
  function aliases(value: unknown, fields: Record<string, string>): Record<string, unknown> {
    const normalized = { ...object(value) };
    for (const [wire, canonical] of Object.entries(fields)) {
      if (!Object.hasOwn(normalized, wire)) continue;
      if (Object.hasOwn(normalized, canonical)) throw new UpstreamError(400, `Duplicate GenAI field: ${canonical}`);
      normalized[canonical] = normalized[wire];
      delete normalized[wire];
    }
    return normalized;
  }
  const body = aliases(value, {
    system_instruction: "systemInstruction", generation_config: "generationConfig",
    tool_config: "toolConfig", cached_content: "cachedContent", safety_settings: "safetySettings",
  }) as GenAIRequestBody;
  const generation = body.generationConfig;
  if (generation !== undefined) {
    const normalized = aliases(generation, {
      max_output_tokens: "maxOutputTokens", top_p: "topP", top_k: "topK", stop_sequences: "stopSequences",
      response_modalities: "responseModalities", response_mime_type: "responseMimeType",
      response_schema: "responseSchema", response_json_schema: "responseJsonSchema", thinking_config: "thinkingConfig",
    });
    if (normalized.maxOutputTokens !== undefined &&
        (typeof normalized.maxOutputTokens !== "number" || !Number.isSafeInteger(normalized.maxOutputTokens) || normalized.maxOutputTokens <= 0)) {
      throw new Error("Invalid maxOutputTokens");
    }
    if (normalized.thinkingConfig !== undefined) {
      const thinking = aliases(normalized.thinkingConfig, {
        thinking_budget: "thinkingBudget", thinking_level: "thinkingLevel", include_thoughts: "includeThoughts",
      });
      if (thinking.thinkingBudget !== undefined && !Number.isSafeInteger(thinking.thinkingBudget)) {
        throw new Error("Invalid thinking budget");
      }
      normalized.thinkingConfig = thinking;
    }
    body.generationConfig = normalized;
  }
  if (body.toolConfig !== undefined) {
    const config = aliases(body.toolConfig, { function_calling_config: "functionCallingConfig" });
    if (config.functionCallingConfig !== undefined) {
      config.functionCallingConfig = aliases(config.functionCallingConfig, { allowed_function_names: "allowedFunctionNames" });
    }
    body.toolConfig = config;
  }
  function normalizeParts(parts: unknown, kind?: "system" | "tool"): NonNullable<GenAIRequestBody["contents"]>[number]["parts"] {
    if (!Array.isArray(parts)) throw new Error("Invalid content parts");
    return parts.map(value => {
      const part = aliases(value, {
        inline_data: "inlineData", file_data: "fileData", function_call: "functionCall",
        function_response: "functionResponse", thought_signature: "thoughtSignature",
        executable_code: "executableCode", code_execution_result: "codeExecutionResult",
      });
      if (part.text !== undefined && typeof part.text !== "string") throw new Error("Invalid text part");
      if (part.inlineData !== undefined && part.fileData !== undefined ||
          (part.functionResponse !== undefined || part.functionCall !== undefined) &&
          (part.inlineData !== undefined || part.fileData !== undefined)) {
        throw new UpstreamError(400, "Use separate GenAI parts for each attachment or function");
      }
      if (kind === "system" && (part.inlineData !== undefined || part.fileData !== undefined || part.functionResponse !== undefined)) {
        throw new UpstreamError(400, "System instructions do not support media attachments");
      }
      if (kind === "tool" && (part.functionCall !== undefined || part.functionResponse !== undefined ||
        (part.text === undefined && part.inlineData === undefined && part.fileData === undefined))) {
        throw new UpstreamError(400, "Unsupported GenAI tool result attachment");
      }
      if (part.inlineData !== undefined) {
        const image = aliases(part.inlineData, { mime_type: "mimeType", display_name: "displayName" });
        if (typeof image.mimeType !== "string" || !image.mimeType.trim() || typeof image.data !== "string" || !image.data.trim()) {
          throw new UpstreamError(400, "inlineData attachment requires mimeType and data");
        }
        image.mimeType = normalizeImageMime(image.mimeType.trim(), image.data);
        part.inlineData = image;
      }
      if (part.fileData !== undefined) {
        const file = aliases(part.fileData, { mime_type: "mimeType", file_uri: "fileUri", display_name: "displayName" });
        if (typeof file.fileUri !== "string" || !file.fileUri || typeof file.mimeType !== "string" || !file.mimeType.trim()) {
          throw new UpstreamError(400, "fileData attachment requires fileUri and an explicit mimeType");
        }
        file.mimeType = file.mimeType.trim();
        part.fileData = file;
      }
      for (const key of ["functionCall", "functionResponse"] as const) {
        if (part[key] !== undefined && typeof object(part[key]).name !== "string") throw new Error("Invalid function part");
      }
      if (part.functionResponse !== undefined) {
        const response = { ...object(part.functionResponse) };
        if (response.parts !== undefined) response.parts = normalizeParts(response.parts, "tool");
        part.functionResponse = response;
      }
      return part;
    });
  }
  if (body.contents !== undefined) {
    if (!Array.isArray(body.contents)) throw new Error("Invalid contents");
    body.contents = body.contents.map(value => {
      const turn = object(value);
      if (turn.role !== undefined && typeof turn.role !== "string") throw new Error("Invalid content role");
      return { ...turn, role: turn.role, parts: normalizeParts(turn.parts, turn.role === "system" ? "system" : undefined) };
    });
  }
  if (body.systemInstruction !== undefined) {
    const instruction = object(body.systemInstruction);
    body.systemInstruction = { ...instruction, parts: normalizeParts(instruction.parts ?? [], "system") };
  }
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) throw new Error("Invalid tools");
    body.tools = body.tools.map(value => {
      const tool = aliases(value, {
        function_declarations: "functionDeclarations", google_search: "googleSearch",
        google_search_retrieval: "googleSearchRetrieval", url_context: "urlContext", code_execution: "codeExecution",
      });
      if (tool.functionDeclarations !== undefined) {
        if (!Array.isArray(tool.functionDeclarations)) throw new Error("Invalid function declarations");
        for (const declaration of tool.functionDeclarations) {
          if (typeof object(declaration).name !== "string") throw new Error("Invalid function declaration");
        }
      }
      return tool;
    });
  }
  return body;
}

export function statelessProfile(req: IncomingMessage): UpstreamProfile | undefined {
  const baseUrl = header(req, "x-upstream-url");
  if (baseUrl === undefined) return undefined;
  const url = validateUpstreamUrl(baseUrl);
  const protocol = header(req, "x-upstream-protocol") ??
    (url.hostname === "generativelanguage.googleapis.com" ? "google-native" : "openai");
  if (!isUpstreamProtocol(protocol)) throw new Error("Invalid upstream protocol");
  return {
    id: "stateless", name: "Header upstream", baseUrl, protocol,
    apiKey: header(req, "x-upstream-key") ?? "", enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
  };
}
