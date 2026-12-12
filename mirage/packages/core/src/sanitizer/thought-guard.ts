import type { GenAIRequestBody, GenAIStreamFrame, ThinkingEffort, UpstreamProfile } from "../types.js";

export type RunawayReason = "thought_time" | "thought_limit" | "repetition_loop" | "max_tokens";

export interface BuiltInGuardProfile {
  tier: "strict" | "standard";
  maxThoughtChars: number;
  streamIdleTimeoutMs: number;
  reasonZh: string;
  reasonEn: string;
}

const STRICT_THOUGHT_PATTERN = /minimax|doubao|seed[-_]?thinking|qwq|deepseek[-_]?r1|reasoner/i;

/**
 * Built-in model-aware guard template so users get safe defaults with zero manual tuning:
 * - High-risk unbounded-thinking models (MiniMax, Doubao, QwQ, DeepSeek R1/reasoner) -> Strict (12K chars / 35s)
 * - Standard models -> 28K chars / 60s, up to 56K for high-effort tool tasks
 */
export function resolveBuiltInGuardProfile(modelId: string, baseUrl = "", effort?: ThinkingEffort, hasTools = false, outputLimit?: number): BuiltInGuardProfile {
  if (STRICT_THOUGHT_PATTERN.test(modelId) || /minimax\.cn/i.test(baseUrl)) {
    return {
      tier: "strict",
      maxThoughtChars: 12_000,
      streamIdleTimeoutMs: 35_000,
      reasonZh: "自动匹配高风险长思考模型（严格防空转：12,000 字 / 35 秒）",
      reasonEn: "Auto-matched unbounded-thinking model (Strict: 12K chars / 35s)",
    };
  }
  // A shared endpoint (e.g. Ark) can serve unrelated model families. Use the selected
  // model, never the host alone, to identify Doubao. This is a character guard,
  // independent of the token limit actually sent to the provider.
  const extended = hasTools && (effort === "high" || effort === "xhigh" || effort === "max")
    && (outputLimit === undefined || outputLimit >= 16_384);
  const limit = extended ? 56_000 : 28_000;
  return {
    tier: "standard",
    maxThoughtChars: limit,
    streamIdleTimeoutMs: 60_000,
    reasonZh: `自动守护（${limit} 字 / 60 秒）`,
    reasonEn: `Automatic guard (${limit} chars / 60s)`,
  };
}

type GuardSettings = Pick<UpstreamProfile, "baseUrl" | "maxThoughtChars" | "streamIdleTimeoutMs" | "thoughtPolicy">;

export function usesResponsiveGuard(settings: GuardSettings) {
  return settings.thoughtPolicy === "responsive" && settings.maxThoughtChars === undefined;
}

/** Resolve per attempt, including fallback models on a shared endpoint. No prompt heuristics. */
export function resolveTaskGuard(upstream: GuardSettings, model: string, effort?: ThinkingEffort,
  hasTools = false, outputLimit?: number) {
  const profile = resolveBuiltInGuardProfile(model, upstream.baseUrl, effort, hasTools, outputLimit);
  const streamIdleTimeoutMs = upstream.streamIdleTimeoutMs ?? profile.streamIdleTimeoutMs;
  if (!usesResponsiveGuard(upstream)) {
    return { streamIdleTimeoutMs, maxThoughtChars: upstream.maxThoughtChars ?? profile.maxThoughtChars,
      maxThoughtMs: undefined };
  }
  const high = effort === "high" || effort === "xhigh" || effort === "max";
  const extended = high && hasTools && outputLimit !== undefined && outputLimit >= 16_384;
  const short = !high && (hasTools || effort === "low" || (outputLimit !== undefined && outputLimit <= 4096));
  const maxThoughtChars = Math.min(profile.maxThoughtChars, short ? 16_000 : extended ? 56_000 : 28_000);
  const maxThoughtMs = maxThoughtChars <= 16_000 ? 60_000 : maxThoughtChars <= 28_000 ? 120_000 : 180_000;
  return { streamIdleTimeoutMs, maxThoughtChars, maxThoughtMs };
}

export interface ThoughtGuardOptions {
  /** Checked on incoming thought frames. Stream silence is handled by the idle timer. */
  maxThoughtMs?: number;
  /** Max pure-thought chars allowed before any answer text or tool call appears. Default: 28000 (~14K-18K tokens). */
  maxThoughtChars?: number;
  /** Minimum chunk size for repetition loop detection. Default: 120 chars. */
  repetitionWindow?: number;
  /** Number of repeated windows required to trigger repetition_loop. Default: 3. */
  repetitionThreshold?: number;
}

/**
 * Monitors streamed GenAI frames for runaway thinking (infinite reasoning or repetition loops
 * with zero answer text / tool calls emitted).
 */
export class ThinkingRunawayGuard {
  private readonly maxThoughtMs?: number;
  private thoughtStartedAt?: number;
  private readonly maxThoughtChars: number;
  private readonly repetitionWindow: number;
  private readonly repetitionThreshold: number;
  private thoughtBuffer = "";
  usage?: GenAIStreamFrame["usageMetadata"];
  private hasAnswerOrTool = false;
  private triggered: RunawayReason | undefined;

  constructor(options: ThoughtGuardOptions = {}) {
    this.maxThoughtMs = options.maxThoughtMs;
    this.maxThoughtChars = options.maxThoughtChars ?? 28_000;
    this.repetitionWindow = options.repetitionWindow ?? 120;
    this.repetitionThreshold = options.repetitionThreshold ?? 3;
  }

  get thoughtChars(): number {
    return this.thoughtBuffer.length;
  }

  get thoughtText(): string {
    return this.thoughtBuffer;
  }

  get answered(): boolean {
    return this.hasAnswerOrTool;
  }

  get runawayReason(): RunawayReason | undefined {
    return this.triggered;
  }

  observeFrame(frame: GenAIStreamFrame, now = performance.now()): RunawayReason | undefined {
    if (this.hasAnswerOrTool || this.triggered) return this.triggered;
    if (frame.usageMetadata) this.usage = frame.usageMetadata;
    if ((frame.candidates?.length ?? 0) > 1 || frame.candidates?.some(c =>
      (c.index ?? 0) !== 0 || (c.finishReason && !["MAX_TOKENS", "STOP"].includes(c.finishReason)))) {
      this.hasAnswerOrTool = true;
      return undefined;
    }
    for (const cand of frame.candidates ?? []) {
      for (const part of cand.content?.parts ?? []) {
        if (part.functionCall || part.inlineData || part.fileData || (!part.thought && typeof part.text === "string" && part.text.trim().length > 0)) {
          this.hasAnswerOrTool = true;
          return undefined;
        }
        if (part.thought && typeof part.text === "string") {
          if (part.text.length) this.thoughtStartedAt ??= now;
          this.thoughtBuffer += part.text;
        }
      }
    }
    if (frame.candidates?.some(c => c.finishReason === "MAX_TOKENS") && this.thoughtBuffer.trim().length) {
      this.triggered = "max_tokens";
      return this.triggered;
    }
    if (this.thoughtBuffer.length >= this.maxThoughtChars) {
      this.triggered = "thought_limit";
      return this.triggered;
    }
    if (this.maxThoughtMs && this.thoughtStartedAt !== undefined && now - this.thoughtStartedAt >= this.maxThoughtMs) {
      this.triggered = "thought_time";
      return this.triggered;
    }
    if (this.detectRepetitionLoop()) {
      this.triggered = "repetition_loop";
      return this.triggered;
    }
    return undefined;
  }

  observeSseChunk(chunk: string | Uint8Array): RunawayReason | undefined {
    if (this.hasAnswerOrTool || this.triggered) return this.triggered;
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const reason = this.observeFrame(JSON.parse(payload) as GenAIStreamFrame);
        if (reason) return reason;
      } catch {
        // Partial JSON line; ignore safely.
      }
    }
    return undefined;
  }

  private detectRepetitionLoop(): boolean {
    const win = this.repetitionWindow;
    const normalized = this.thoughtBuffer.slice(-win * (this.repetitionThreshold + 8)).replace(/\s+/g, " ").trim();
    if (normalized.length < win * this.repetitionThreshold) return false;
    const tail = normalized.slice(-win * (this.repetitionThreshold + 4));
    const needle = tail.slice(-win);
    if (needle.length < win) return false;
    let count = 0;
    let pos = 0;
    while (pos <= tail.length - win) {
      const idx = tail.indexOf(needle, pos);
      if (idx === -1) break;
      count++;
      if (count >= this.repetitionThreshold) return true;
      pos = idx + win;
    }
    return false;
  }
}

/**
 * Checks whether a non-streaming response exhausted output tokens purely on thinking
 * without producing any answer text or tool calls.
 */
export function extractThoughtOnlyOverflow(frame: GenAIStreamFrame | undefined): string | undefined {
  if (frame?.candidates?.length !== 1) return undefined;
  let thought = "";
  let hasAnswer = false;
  let hitMaxTokens = false;
  for (const cand of frame.candidates) {
    if (cand.finishReason === "MAX_TOKENS") hitMaxTokens = true;
    for (const part of cand.content?.parts ?? []) {
      if (part.functionCall || part.inlineData || part.fileData || (!part.thought && typeof part.text === "string" && part.text.trim().length > 0)) {
        hasAnswer = true;
      } else if (part.thought && typeof part.text === "string") {
        thought += part.text;
      }
    }
  }
  if (hitMaxTokens && !hasAnswer && thought.trim().length > 0) return thought;
  return undefined;
}

/** Keep the original conversation and constraints, never turn hidden reasoning into a visible assistant message. */
export function buildThoughtContinuationBody(
  body: GenAIRequestBody, options?: string | { cap: number; budget: number; native: boolean }, _legacyMaxChars?: number,
): GenAIRequestBody {
  // Older callers supplied a draft string. Never forward it.
  const { cap, budget, native } = typeof options === "object" ? options :
    { cap: body.generationConfig?.maxOutputTokens ?? 2048, budget: 0, native: false };
  const config = body.toolConfig?.functionCallingConfig;
  const prompt = body.contents?.findLast(t => t.role === "user" && t.parts.some(p => p.text))?.parts.map(p => p.text ?? "").join("") ?? "";
  // A declaration alone does not give the gateway permission to request an action.
  const forbidden = config?.mode?.toUpperCase() === "NONE" ||
    /(?:不用|不要|禁止|不准|不得|不调用|不使用).{0,12}工具|(?:no|without|do not use|don't use) (?:any )?tools?/i.test(prompt);
  const names = new Set(forbidden ? [] : config?.allowedFunctionNames ?? []);
  const declarations = body.tools?.flatMap(t => t.functionDeclarations ?? [])
    .filter(d => names.has(d.name) && ["read_file", "read_record", "list_dir", "view_file"].includes(d.name)) ?? [];
  const instruction = [
    "The previous generation stopped before delivering an answer. Continue the original task under its original constraints and output format.",
    "Recheck the answer against the available evidence. Do not assume the task is complete or turn a guess into an exact result.",
    declarations.length ? "If verification needs an allowed read, return one structured read request only." : "Do not call tools.",
    "If you cannot verify the result, state what remains unresolved without inventing values. Do not reveal internal reasoning or metadata.",
  ].join(" ");
  const { thinkingConfig: _previous, ...generation } = body.generationConfig ?? {};
  return {
    ...body,
    generationConfig: { ...generation, maxOutputTokens: cap,
      ...(native && budget ? { thinkingConfig: { thinkingBudget: budget } } : {}) },
    tools: declarations.length ? [{ functionDeclarations: declarations }] : [],
    toolConfig: declarations.length
      ? { functionCallingConfig: { mode: "AUTO", allowedFunctionNames: declarations.map(d => d.name) } }
      : undefined,
    contents: [...body.contents ?? [], { role: "user", parts: [{ text: instruction }] }],
  };
}
