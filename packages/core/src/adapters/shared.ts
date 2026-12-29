import { completeToolArguments } from "../sanitizer/tool-json.js";
import { requestImages, wireImageCount } from "../media.js";
import { dispatchFetch } from "./transport.js";
import type { MeterTarget, UsageMeter, SettleUsage } from "../inspector/usage-budget-types.js";
import { ResilientSseParser, ToolCallIdTracker } from "../sanitizer/index.js";
import { SseRawLineLimitError } from "../sanitizer/sse-parser.js";
import type {
  GenAIPart, GenAIRequestBody, GenAIStreamFrame, GenAIUsageMetadata,
  SanitizerAuditEvent, ThinkingEffort, TopologyContext, UpstreamProfile,
} from "../types.js";

export { normalizeImageMime } from "./image-mime.js";

export interface AdapterOptions {
  effort?: ThinkingEffort;
  singlePost?: boolean;
  budgetTokens?: number;
  disableThinking?: boolean;
  continuation?: boolean;
  maxOutputTokensCap?: number;
  includeStreamOptions?: boolean;
  requireCompleteText?: boolean;
}

export interface AdapterContext extends MeterTarget {
  imageCapability?: (upstream: UpstreamProfile, model: string) => boolean | undefined;
  observeImagePost?: TopologyContext["observeImagePost"];
  requireImages?: boolean;
  trackImages?: boolean;
  /** An adapter is assembling a tool call. No executable frame has been sent yet. */
  onStreamProgress?(): void;
  onUsage?(usage: GenAIUsageMetadata): void;
  /** An unsafe tool was filtered from this response. Do not generate a continuation. */
  onUnsafeTool?(): void;
  /** Keep a wire failure distinct from an explicit rejection before replaying. */
  onPostState?(state: "unknown" | "accepted" | "rejected"): void;
  meter?: UsageMeter;
  beforePost?: (body: unknown) => SettleUsage | undefined;
  body: GenAIRequestBody;
  options: AdapterOptions;
  extra?: { used: boolean };
  isStream: boolean;
  countTokens?: boolean;
  signal: AbortSignal;
  incomingHeaders?: Headers;
  audits: SanitizerAuditEvent[];
  onFirstChunk(): void;
  writeFrame?(frame: GenAIStreamFrame): Promise<void>;
  writeSse(chunk: string | Uint8Array): Promise<void>;
}

export interface AdapterResult {
  response?: unknown;
  usage?: GenAIUsageMetadata;
}

export class UpstreamError extends Error {
  constructor(
    readonly statusCode: number,
    message = "Upstream request failed",
    readonly retryAfterMs?: number,
    readonly isContextOverflow = false,
    readonly rateLimit?: "TPM" | "RPM",
  ) {
    super(message);
  }

  get cooldownMs(): number {
    return this.retryAfterMs ?? 30_000;
  }

  get retryAfterSeconds(): number | undefined {
    return this.statusCode === 429 ? Math.ceil(this.cooldownMs / 1000) : undefined;
  }
}

export class UpstreamImageRejection extends UpstreamError {
  constructor(status: number, message: string) {
    super(status, message + " Choose an image-capable model or configure a vision fallback to describe the image.");
  }
}

const imagePosts = new WeakMap<Response, { count: number; ctx: AdapterContext; reject?: () => boolean }>();

export function parseRetryAfterMs(headerValue: string | null, maxMs = 15_000): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(maxMs, Math.round(seconds * 1000));
  }
  if (Number.isFinite(seconds) || !/[a-z]/i.test(trimmed)) return undefined;
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    return delta > 0 ? Math.min(maxMs, delta) : 0;
  }
  return undefined;
}

export function endpoint(base: string, suffix: string, version: string, appendVersion = false): URL {
  const url = new URL(base);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new UpstreamError(400, "Invalid upstream URL");
  }
  const path = url.pathname.replace(/\/+$/, "");
  if (path.endsWith(suffix)) {
    if (appendVersion) url.pathname = path;
    return url;
  }
  const versionSegment = "/" + version;
  const hasVersionSegment = /\/v\d+(?:alpha|beta)?$/i.test(path);
  const needsVersion = !path || (appendVersion && !path.endsWith(versionSegment) && !hasVersionSegment);
  url.pathname = path + (needsVersion ? versionSegment : "") + suffix;
  return url;
}

export async function post(ctx: AdapterContext, url: URL, headers: Headers, body: unknown): Promise<Response> {
  headers.set("content-type", "application/json");
  const expected = requestImages(ctx.body).length;
  const sent = wireImageCount(ctx.upstream.protocol, body);
  const omit = ctx.upstream.sanitizer.downgradeImagesToText;
  if ((sent && (omit || ctx.imageCapability?.(ctx.upstream, ctx.model) === false)) ||
      (ctx.requireImages && !sent) || (!omit && sent !== expected)) {
    const detail = "Image delivery blocked. Check the target's image support and attachment format.";
    ctx.audits.push({ rule: "image_blocked", detail, count: Math.max(expected, sent) });
    throw new UpstreamError(400, detail);
  }
  ctx.signal.throwIfAborted();
  const settle = ctx.beforePost?.(body);
  const observation = sent && !ctx.countTokens ? ctx.observeImagePost?.(ctx.upstream, ctx.model) : undefined;
  if (expected || sent || ctx.trackImages) {
    const omitted = Math.max(0, expected - sent);
    ctx.audits.push({
      rule: "image_delivery", detail: "Image POST to " + ctx.model + " (" + sent + " sent, " + omitted + " omitted)",
      delivery: { upstreamId: ctx.upstream.id, model: ctx.model, role: ctx.billingRole ?? "primary", sent, omitted },
    });
  }
  try {
    ctx.onPostState?.("unknown");
    const response = await dispatchFetch(url, {
      method: "POST", headers, body: JSON.stringify(body), signal: ctx.signal, redirect: "manual",
    }, ctx.upstream.networkMode);
    // Timeouts, internal errors and broken upstream links do not establish non-execution.
    if (![408, 500, 502, 504].includes(response.status)) {
      ctx.onPostState?.(response.ok ? "accepted" : "rejected");
    }
    // Protocol compatibility retries may issue more than one POST per adapter invocation.
    if (!response.ok) settle?.(response.status);
    if (sent && !ctx.countTokens && (response.status === 400 || response.status === 422)) {
      imagePosts.set(response, { count: sent, ctx, reject: observation?.reject });
    }
    return response;
  } catch {
    ctx.signal.throwIfAborted();
    throw new UpstreamError(502, "Upstream connection failed");
  }
}

const CONTEXT_OVERFLOW_RE = /context_length_exceeded|maximum context length|prompt is too long|input is too long|token limit|too many tokens|exceeds the maximum|request too large|context window/i;

export function isContextOverflowText(text: string): boolean {
  return CONTEXT_OVERFLOW_RE.test(text);
}

const SECRET_REDACT_RE = /\b(sk-[a-zA-Z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,}|Bearer\s+[a-zA-Z0-9._~+/-]{8,}|api[_-]?key[=:]\s*['"]?[a-zA-Z0-9_-]{8,}['"]?)/gi;

function dedupeRequestIds(text: string): string {
  // Collapse nested "(request id: outer (request id: inner))" wrappers before deduplicating repeated suffixes.
  let collapsed = text;
  let prev: string;
  do {
    prev = collapsed;
    collapsed = collapsed.replace(
      /(\(\s*request[\s_-]*id\s*:[^()]*?)\s*\(\s*request[\s_-]*id\s*:[^()]*\)/gi,
      "$1",
    );
  } while (collapsed !== prev);

  let seenValid = false;
  return collapsed
    .replace(/\s*\(\s*request[\s_-]*id\s*:\s*([^()]*?)\)/gi, (_match, id: string, offset: number) => {
      const trimmedId = id.trim();
      if (!trimmedId || seenValid) return "";
      seenValid = true;
      const prefix = offset > 0 && !/\s/.test(collapsed[offset - 1]!) ? " " : "";
      return `${prefix}(request id: ${trimmedId})`;
    })
    .replace(/\s+/g, " ")
    .trim();
}

export function extractRedactedUpstreamErrorDetail(rawText: string): string {
  if (!rawText) return "";
  let candidate = rawText;
  try {
    const parsed = JSON.parse(rawText) as {
      error?: string | { message?: string; detail?: string };
      message?: string;
      detail?: string;
    };
    if (typeof parsed?.error === "string") candidate = parsed.error;
    else if (typeof parsed?.error?.message === "string") candidate = parsed.error.message;
    else if (typeof parsed?.error?.detail === "string") candidate = parsed.error.detail;
    else if (typeof parsed?.message === "string") candidate = parsed.message;
    else if (typeof parsed?.detail === "string") candidate = parsed.detail;
  } catch {
    // Plain text error body
  }
  const normalized = candidate
    .replace(SECRET_REDACT_RE, "[REDACTED]")
    .replace(/\s+/g, " ")
    .trim();
  return dedupeRequestIds(normalized).slice(0, 240);
}

export function formatUpstreamHttpError(status: number, rawBody?: string): string {
  const detail = rawBody ? extractRedactedUpstreamErrorDetail(rawBody) : "";
  return detail ? `Upstream returned HTTP ${status}: ${detail}` : `Upstream returned HTTP ${status}`;
}

const NON_MODALITY_ERROR = /\b(?:mime|media type|content.type|format|size|dimensions|resolution|too (?:large|small|many)|base64|invalid (?:image|url)|(?:image|attachment) urls?|image_url|file_uri|parameter|field|api[ _-]?key|quota|token limit|rate.limit)\b|格式|大小|尺寸|链接|網址|参数|參數|字段|限流|鉴权|驗證/i;
const LIMITED_MODALITY_ERROR = /\b(?:in|from|for) (?:a |the )?(?:(?:system|developer|assistant|tool) (?:messages?|results?|outputs?|roles?|calls?)|(?:non-)?streaming(?: mode)?)\b/i;
const IMAGE_REJECTION_MESSAGES = [
  /\b(?:models?|endpoint)\b[^.!?\n]{0,80}\b(?:does not|doesn't|do not|cannot|can't) (?:support|accept|process|handle) (?:the )?(?:image (?:inputs?|attachments?|content)|images|(?:visual|vision|multimodal) inputs?)\b/i,
  /\b(?:images?|image (?:inputs?|attachments?|content)|(?:visual|vision|multimodal) inputs?) (?:is |are )?(?:not supported|not accepted|unsupported) (?:by|for|with|on) (?:the |this |your )?(?:current |selected |specified |requested )?(?:models?|endpoint)\b/i,
  /\b(?:models?|endpoint)\b[^.!?\n]{0,80}\b(?:only (?:supports?|accepts?|allows?) (?:plain )?text(?:-only)?(?: inputs?| messages?)?|(?:is|are) text-only)\b/i,
  /\b(?:this|it) is (?:a )?text-only model\b/i,
  /(?:模型|接口)[^。！？\n]{0,36}(?:不(?:支持|接受|接收|處理|处理)(?:输入|輸入)?(?:图片|圖像|图像|圖片|视觉|視覺|多模态|多模態)|(?:仅|僅|只)(?:支持|接受|接收)(?:纯|純)?(?:文字|文本))/i,
];
const IMAGE_REJECTION_CODES = new Set([
  "image_input_not_supported", "unsupported_image_input", "model_does_not_support_images",
  "vision_not_supported", "multimodal_input_not_supported",
]);

function isImageRejection(rawText: string): boolean {
  const detail = extractRedactedUpstreamErrorDetail(rawText);
  if (NON_MODALITY_ERROR.test(detail) || LIMITED_MODALITY_ERROR.test(detail)) return false;
  if (IMAGE_REJECTION_MESSAGES.some(pattern => pattern.test(detail))) return true;
  try {
    const parsed = JSON.parse(rawText) as { code?: unknown; error?: { code?: unknown } };
    const code = parsed?.error?.code ?? parsed?.code;
    return typeof code === "string" && IMAGE_REJECTION_CODES.has(code.toLowerCase());
  } catch {
    return false;
  }
}

export function checkImageRejection(response: Response, rawText: string): void {
  const posted = imagePosts.get(response);
  if (!posted || posted.ctx.signal.aborted || !isImageRejection(rawText)) return;
  posted.reject?.();
  posted.ctx.audits.push({
    rule: "image_rejected",
    detail: "The upstream explicitly rejected image input for " + posted.ctx.model,
    count: posted.count,
  });
  throw new UpstreamImageRejection(response.status, formatUpstreamHttpError(response.status, rawText));
}

// Some services only expose the quota window in an error code, others in the message.
function minuteLimit(text: string): UpstreamError["rateLimit"] {
  if (/\btpm\b|tpmratelimit|tokens?[\s_-]*(?:per|\/)[\s_-]*min(?:ute)?\b/i.test(text)) return "TPM";
  if (/\brpm\b|rpmratelimit|requests?[\s_-]*(?:per|\/)[\s_-]*min(?:ute)?\b/i.test(text)) return "RPM";
  return undefined;
}

export async function requireOk(response: Response): Promise<void> {
  if (response.ok) return;
  const limited = response.status === 429;
  const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"), limited ? 86_400_000 : undefined);
  let isContextOverflow = response.status === 413;
  let rawText = "";
  if (response.status === 403 || response.status === 400 || response.status === 413 || response.status === 422 || response.status === 429 || response.status >= 500) {
    try {
      const probeText = (await response.text()).slice(0, 2048);
      if (response.status !== 403) rawText = probeText;
      if (!limited && isContextOverflowText(probeText)) isContextOverflow = true;
    } catch {
      // Ignore body read failure.
    }
  } else {
    await response.body?.cancel();
  }
  const rateLimit = limited ? minuteLimit(rawText) : undefined;
  checkImageRejection(response, rawText);
  throw new UpstreamError(response.status, formatUpstreamHttpError(response.status, rawText),
    retryAfterMs ?? (rateLimit ? 60_000 : undefined), isContextOverflow, rateLimit);
}

export async function* chunks(response: Response): AsyncGenerator<Uint8Array> {
  if (!response.body) throw new UpstreamError(502, "Upstream response has no body");
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } catch {
    throw new UpstreamError(502, "Upstream response was interrupted");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function* events<T>(response: Response, onDone?: () => void): AsyncGenerator<T> {
  const parser = new ResilientSseParser();
  const decoder = new TextDecoder();

  function push(text: string): ReturnType<ResilientSseParser["push"]> {
    try {
      return parser.push(text);
    } catch (error) {
      if (error instanceof SseRawLineLimitError) throw new UpstreamError(502, error.message);
      throw error;
    }
  }

  function* decode(batch: ReturnType<ResilientSseParser["push"]>): Generator<T | null> {
    for (const event of batch) {
      if (event.type === "done") {
        onDone?.();
        yield null;
        return;
      }
      if (event.type === "error_json") throw new UpstreamError(502, "Upstream sent an error event");
      try {
        yield JSON.parse(event.payload) as T;
      } catch {
        throw new UpstreamError(502, "Upstream sent malformed SSE JSON");
      }
    }
  }

  for await (const chunk of chunks(response)) {
    for (const event of decode(push(decoder.decode(chunk, { stream: true })))) {
      if (event === null) return;
      yield event;
    }
  }
  for (const event of decode([...push(decoder.decode()), ...parser.flush()])) {
    if (event === null) return;
    yield event;
  }
}

export async function readJson<T>(response: Response): Promise<T> {
  try {
    const value = await response.json() as T;
    if (!value || typeof value !== "object" || ("error" in value && value.error != null)) throw new Error();
    return value;
  } catch {
    throw new UpstreamError(502, "Upstream returned an invalid JSON response");
  }
}

export function frame(parts: GenAIPart[], finishReason?: string, usageMetadata?: GenAIUsageMetadata, index = 0): GenAIStreamFrame {
  return {
    candidates: parts.length || finishReason
      ? [{ index, content: parts.length ? { role: "model", parts } : undefined, finishReason }]
      : undefined,
    usageMetadata,
  };
}

export function createSseWriter(ctx: AdapterContext) {
  let started = false;
  return async (value: GenAIStreamFrame | Uint8Array): Promise<void> => {
    ctx.signal.throwIfAborted();
    if (ctx.writeFrame && !(value instanceof Uint8Array)) return ctx.writeFrame(value);
    const chunk = value instanceof Uint8Array ? value : "data: " + JSON.stringify(value) + "\n\n";
    if (!started) {
      started = true;
      ctx.onFirstChunk();
    }
    await ctx.writeSse(chunk);
  };
}

export function tokenUsage(
  prompt = 0,
  output = 0,
  total = prompt + output,
  cached?: number,
  thoughts?: number,
  cacheCreation?: number,
): GenAIUsageMetadata {
  const usage: GenAIUsageMetadata = { promptTokenCount: prompt, candidatesTokenCount: output, totalTokenCount: total };
  if (typeof cached === "number" && cached > 0) usage.cachedContentTokenCount = cached;
  if (typeof cacheCreation === "number" && cacheCreation > 0) usage.cacheCreationInputTokenCount = cacheCreation;
  if (typeof thoughts === "number" && thoughts > 0) usage.thoughtsTokenCount = thoughts;
  return usage;
}

export function finishReason(reason: string): string {
  if (["stop", "tool_calls", "function_call", "end_turn", "stop_sequence", "tool_use"].includes(reason)) return "STOP";
  if (["length", "max_tokens", "max_output_tokens", "model_context_window_exceeded"].includes(reason)) return "MAX_TOKENS";
  if (["content_filter", "refusal"].includes(reason)) return "SAFETY";
  return "OTHER";
}

export function systemText(body: GenAIRequestBody): string {
  return [
    ...(body.systemInstruction ?? body.system_instruction)?.parts ?? [],
    ...(body.contents ?? []).filter(turn => turn.role === "system").flatMap(turn => turn.parts),
  ].map(part => part.text ?? "").filter(Boolean).join("\n");
}

export function maxTokens(body: GenAIRequestBody, upstream: UpstreamProfile, opts: AdapterOptions, audits: SanitizerAuditEvent[]) {
  const requested = body.generationConfig?.maxOutputTokens;
  const cap = opts.maxOutputTokensCap ?? upstream.sanitizer.maxOutputTokensCap;
  if (requested !== undefined && cap !== undefined && requested > cap) {
    audits.push({ rule: "max_tokens_clamped", detail: "Clamped maxOutputTokens to " + cap });
    return cap;
  }
  return requested ?? cap;
}

export function imagePlaceholder(mimeType: string, audits: SanitizerAuditEvent[]): string {
  audits.push({ rule: "image_downgraded", detail: "Replaced inline image with text" });
  return "[Image omitted: " + mimeType + "]";
}

export function coerceToolArgsBySchema(
  toolName: string | undefined,
  args: Record<string, unknown>,
  ctx: AdapterContext,
): Record<string, unknown> {
  if (!toolName) return args;
  const decl = (ctx.body.tools ?? [])
    .flatMap(t => t.functionDeclarations ?? [])
    .find(d => d.name === toolName);
  const schemaRoot = (decl?.parameters ?? (decl as unknown as { parametersJsonSchema?: Record<string, unknown> })?.parametersJsonSchema) as
    | { properties?: Record<string, { type?: string }> }
    | undefined;
  const properties = schemaRoot?.properties;
  if (!properties || typeof properties !== "object") return args;

  let changed = false;
  const out: Record<string, unknown> = { ...args };
  for (const [key, val] of Object.entries(args)) {
    const prop = properties[key];
    const expectedType = typeof prop?.type === "string" ? prop.type.toLowerCase() : "";
    if (!expectedType) continue;

    if (expectedType === "object" && typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed.startsWith("{")) {
        const parsed = completeToolArguments(trimmed, true, ctx.audits);
        if (parsed) {
          out[key] = parsed;
          changed = true;
        }
      }
    } else if (expectedType === "array" && typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed.startsWith("[")) {
        try {
          const parsed: unknown = JSON.parse(trimmed);
          if (Array.isArray(parsed)) {
            out[key] = parsed;
            changed = true;
          }
        } catch { /* leave as-is */ }
      }
    } else if ((expectedType === "integer" || expectedType === "number") && typeof val === "string") {
      const trimmed = val.trim();
      if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
        out[key] = Number(trimmed);
        changed = true;
      }
    } else if (expectedType === "boolean" && typeof val === "string") {
      const lower = val.trim().toLowerCase();
      if (lower === "true" || lower === "false") {
        out[key] = lower === "true";
        changed = true;
      }
    } else if (expectedType === "string" && val !== null && typeof val === "object") {
      out[key] = JSON.stringify(val);
      changed = true;
    }
  }
  if (changed) {
    ctx.audits.push({ rule: "tool_arg_coerced", detail: `Coerced tool arguments to match declared schema for ${toolName}` });
  }
  return out;
}

export function parseArguments(raw: string, ctx: AdapterContext, toolName?: string): Record<string, unknown> {
  const parsed = completeToolArguments(raw, !!ctx.upstream.sanitizer.salvageMalformedToolJson, ctx.audits);
  if (!parsed) {
    ctx.audits.push({ rule: "tool_arguments_missing", detail: "Blocked invalid or incomplete tool JSON before execution" });
    throw new UpstreamError(502, "Upstream returned incomplete tool arguments");
  }
  return coerceToolArgsBySchema(toolName, parsed, ctx);
}

const SAFE_TOOL_ID_RE = /^[a-zA-Z0-9_-]{1,40}$/;

function stableToolIdHash(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `call_${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

export function historyToolIds(audits: SanitizerAuditEvent[], preserveOriginal = true) {
  const tracker = new ToolCallIdTracker();
  const mapped = new Map<string, string>();
  const used = new Set<string>();
  const pending = new Map<string, string[]>();
  const active = new Set<string>();

  return {
    register(name: string, original?: string): string {
      let chosen: string | undefined;
      if (preserveOriginal && original) {
        if (SAFE_TOOL_ID_RE.test(original) && !used.has(original)) {
          chosen = original;
        } else {
          // Deterministic short hash of original ID so sliding-window truncation never renumbers surviving turns
          let candidate = stableToolIdHash(`${name}:${original}`);
          let suffix = 2;
          while (used.has(candidate)) {
            candidate = `${stableToolIdHash(`${name}:${original}`)}_${suffix++}`;
          }
          chosen = candidate;
          audits.push({ rule: "tool_id_mapped", detail: "Normalized non-standard tool call ID deterministically" });
        }
      }
      const id = tracker.registerCall(name, chosen);
      used.add(id);
      if (original) mapped.set(original, id);
      const queue = pending.get(name) ?? [];
      queue.push(id);
      pending.set(name, queue);
      active.add(id);
      if (!chosen) {
        audits.push({ rule: "tool_id_mapped", detail: "Assigned a short tool call ID" });
      }
      return id;
    },
    resolve(name: string, original?: string): string | undefined {
      const queue = pending.get(name);
      const id = (original ? mapped.get(original) : undefined) ?? queue?.find(candidate => active.has(candidate));
      if (id && active.delete(id)) return id;
      return undefined;
    },
  };
}
