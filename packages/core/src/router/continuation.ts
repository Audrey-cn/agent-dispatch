import { executeAdapter, UpstreamError, type AdapterContext, type AdapterResult } from "../adapters/index.js";
import { buildThoughtContinuationBody, type RunawayReason } from "../sanitizer/thought-guard.js";
import type { GenAIStreamFrame, GenAIUsageMetadata, ContinuationTrace } from "../types.js";

interface PlanInput {
  reason: RunawayReason;
  mode: "conservative" | "quick" | "adaptive" | "off";
  spent: boolean;
  high: boolean;
  limit: number;
  budget?: number;
  manual: boolean;
}

export function decideContinuation(input: PlanInput) {
  const cap = Math.min(input.limit, input.high ? 4096 : 2048);
  if (input.mode === "off" || input.spent || cap < 1 ||
      (input.mode === "conservative" && input.reason === "max_tokens")) return { action: "stop", cap: 0, budget: 0 } as const;
  const budget = Math.min(Math.floor(cap / 2), input.budget ?? Infinity);
  if (input.mode === "adaptive" && input.reason === "max_tokens" && budget < 1024) {
    return { action: "stop", cap: 0, budget: 0 } as const;
  }
  const limited = input.mode === "adaptive" && input.reason !== "repetition_loop" && input.reason !== "thought_time" &&
    !(input.manual && input.reason === "thought_limit") && budget >= 1024;
  return { action: limited ? "limited" : "quick", cap, budget: limited ? budget : 0 } as const;
}

export function addUsage(a?: GenAIUsageMetadata, b?: GenAIUsageMetadata): GenAIUsageMetadata | undefined {
  if (!a || !b) return a ?? b;
  const sum: GenAIUsageMetadata = {
    promptTokenCount: a.promptTokenCount + b.promptTokenCount,
    candidatesTokenCount: a.candidatesTokenCount + b.candidatesTokenCount,
    totalTokenCount: a.totalTokenCount + b.totalTokenCount,
  };
  for (const key of ["cachedContentTokenCount", "cacheCreationInputTokenCount", "thoughtsTokenCount"] as const) {
    if (a[key] !== undefined || b[key] !== undefined) sum[key] = (a[key] ?? 0) + (b[key] ?? 0);
  }
  return sum;
}

export async function continueOnce(ctx: AdapterContext, reason: RunawayReason, thought: string,
  limit: number, idleMs: number, firstUsage?: GenAIUsageMetadata, desktopTask = false): Promise<AdapterResult> {
  ctx.signal.throwIfAborted();
  const { upstream, body, options } = ctx;
  const mode = upstream.continuationMode ?? "conservative";
  // Desktop owns the tool loop. Synthesizing a tool-less final answer here ends that loop.
  const native = desktopTask && ctx.isStream && mode !== "off";
  const plan = native ? { action: "handoff", cap: 0, budget: 0 } as const : decideContinuation({ mode, reason, spent: !!ctx.extra?.used,
    high: ["high", "xhigh", "max"].includes(options.effort ?? ""),
    budget: body.generationConfig?.thinkingConfig?.thinkingBudget,
    limit, manual: upstream.maxThoughtChars !== undefined });
  const trace: ContinuationTrace = { trigger: reason, action: plan.action, elapsedMs: 0, extra: 0,
    outcome: "incomplete", usageComplete: !!firstUsage && !ctx.extra?.used, chars: thought.length, tools: 0 };
  ctx.audits.push({ rule: native ? "desktop_handoff" : plan.action === "stop" ? "continuation_stopped" : "thinking_runaway_rescued",
    detail: `${native ? "Returned control to Desktop" : plan.action === "stop" ? "Stopped" : "Continuation requested"} (${reason}, ${thought.length} chars, ${plan.action})`, continuation: trace });
  if (native || plan.action === "stop") {
    const frame: GenAIStreamFrame = { candidates: [{ index: 0, finishReason: "MAX_TOKENS" }], usageMetadata: firstUsage };
    if (ctx.isStream) await ctx.writeSse("data: " + JSON.stringify(frame) + "\n\n");
    return { response: ctx.isStream ? undefined : frame, usage: firstUsage };
  }
  if (ctx.extra) ctx.extra.used = true;
  trace.extra = 1;
  const start = performance.now();
  const request = buildThoughtContinuationBody(body, {
    cap: plan.cap, budget: plan.budget, native: upstream.protocol === "google-native",
  });
  const timer = new AbortController();
  const expire = () => timer.abort(new UpstreamError(504, "Continuation timed out"));
  const total = setTimeout(expire, 60_000);
  let idle: ReturnType<typeof setTimeout> | undefined;
  const arm = (ms: number) => { clearTimeout(idle); if (ms > 0) idle = setTimeout(expire, ms); };
  arm(upstream.ttfbTimeoutMs ?? 30_000);
  const observe = (frame: GenAIStreamFrame) => {
    for (const c of frame.candidates ?? []) {
      for (const p of c.content?.parts ?? []) {
        if (p.functionCall) trace.tools++;
        if (!p.thought && (p.text?.trim() || p.inlineData || p.fileData)) trace.outcome = "answer";
      }
      if (trace.tools) trace.outcome = "tool";
      if (c.finishReason && c.finishReason !== "STOP") trace.outcome = "incomplete";
      if (c.finishReason === "STOP" && trace.outcome === "incomplete") c.finishReason = "MAX_TOKENS";
    }
  };
  try {
    const res = await executeAdapter({
      ...ctx, body: request, signal: AbortSignal.any([ctx.signal, timer.signal]),
      options: { disableThinking: !plan.budget, ...(plan.budget ? { effort: "low", budgetTokens: plan.budget } : {}),
        maxOutputTokensCap: plan.cap, continuation: true, singlePost: true },
      onStreamProgress() { arm(idleMs); },
      async writeSse(chunk) {
        arm(idleMs);
        const frame = JSON.parse(String(chunk).slice(5)) as GenAIStreamFrame;
        observe(frame);
        if (frame.usageMetadata) frame.usageMetadata = addUsage(firstUsage, frame.usageMetadata);
        await ctx.writeSse("data: " + JSON.stringify(frame) + "\n\n");
      },
    });
    if (res.response) {
      const frame = res.response as GenAIStreamFrame;
      observe(frame);
      frame.usageMetadata = addUsage(firstUsage, res.usage);
    }
    trace.usageComplete = !!firstUsage && !!res.usage;
    return { ...res, usage: addUsage(firstUsage, res.usage) };
  } catch (error) {
    trace.outcome = ctx.signal.aborted ? "cancelled" : "failed";
    trace.usageComplete = false;
    throw timer.signal.aborted ? timer.signal.reason : error;
  } finally {
    clearTimeout(total);
    clearTimeout(idle);
    trace.elapsedMs = Math.round(performance.now() - start);
  }
}

