import { AsyncLocalStorage } from "node:async_hooks";
import type { IncomingMessage, ServerResponse } from "node:http";
import { UpstreamError } from "../adapters/index.js";
import { object } from "../config/atomic.js";
import { isUpstreamProtocol, validateUpstreamUrl } from "../router/store.js";
import { DEFAULT_SANITIZER_FLAGS, type GenAIRequestBody, type UpstreamProfile } from "../types.js";

export const HOST = "127.0.0.1";
export const MAX_BODY_BYTES = 32 * 1024 * 1024;

// Imports and verification can await I/O before committing. Keep the receipt
// local to that mutation, without adding UI metadata to saved routes or exports.
export const adminWrite = new AsyncLocalStorage<{ changed: boolean }>();

export function json(res: ServerResponse, status: number, body: unknown): void {
  if (status === 200 && adminWrite.getStore()?.changed) res.setHeader("x-mirage-antigravity-changed", "1");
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
  const body = object(value) as GenAIRequestBody;
  const generation = body.generationConfig;
  if (generation !== undefined) {
    object(generation);
    if (generation.maxOutputTokens !== undefined &&
        (!Number.isSafeInteger(generation.maxOutputTokens) || generation.maxOutputTokens <= 0)) {
      throw new Error("Invalid maxOutputTokens");
    }
    if (generation.thinkingConfig !== undefined) {
      const thinking = object(generation.thinkingConfig);
      if (thinking.thinkingBudget !== undefined && !Number.isSafeInteger(thinking.thinkingBudget)) {
        throw new Error("Invalid thinking budget");
      }
    }
  }
  function checkParts(parts: unknown): void {
    if (!Array.isArray(parts)) throw new Error("Invalid content parts");
    for (const value of parts) {
      const part = object(value);
      if (part.text !== undefined && typeof part.text !== "string") throw new Error("Invalid text part");
      if (part.inlineData !== undefined) {
        const image = object(part.inlineData);
        if (typeof image.mimeType !== "string" || typeof image.data !== "string") throw new Error("Invalid inlineData part");
      }
      for (const key of ["functionCall", "functionResponse"] as const) {
        if (part[key] !== undefined && typeof object(part[key]).name !== "string") throw new Error("Invalid function part");
      }
      if (part.functionResponse !== undefined) {
        const response = object(part.functionResponse);
        if (response.parts !== undefined) checkParts(response.parts);
      }
    }
  }
  if (body.contents !== undefined) {
    if (!Array.isArray(body.contents)) throw new Error("Invalid contents");
    for (const turn of body.contents) checkParts(object(turn).parts);
  }
  for (const instruction of [body.systemInstruction, body.system_instruction]) {
    if (instruction !== undefined) checkParts(object(instruction).parts ?? []);
  }
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) throw new Error("Invalid tools");
    for (const tool of body.tools) {
      const declarations = object(tool).functionDeclarations;
      if (declarations === undefined) continue;
      if (!Array.isArray(declarations)) throw new Error("Invalid function declarations");
      for (const declaration of declarations) {
        if (typeof object(declaration).name !== "string") throw new Error("Invalid function declaration");
      }
    }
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
