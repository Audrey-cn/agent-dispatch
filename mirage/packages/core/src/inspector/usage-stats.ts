import { readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite, isMissing, jsonText, object } from "../config/atomic.js";
import type { InspectorRecord } from "../types.js";

export type StatsPeriod = "day" | "week" | "month" | "year";

type Outcome = NonNullable<InspectorRecord["continuity"]>["state"] | "cancelled" | "failed" | "unknown"
  | "resultRequests" | "receipts" | "toolRejected" | "toolRetried" | "correctedTool"
  | "rateLimited" | "cooldownSkipped" | "rescueAttempts" | "rescueAnswers" | "rescueTools"
  | "rescueSlow" | "rescueFailed" | "rescueIncomplete";
export type UsageOutcomes = Partial<Record<Outcome, number>>;

function recordOutcome(counts: UsageOutcomes, entry: InspectorRecord): void {
  const state = entry.statusCode === 499 ? "cancelled" : entry.statusCode >= 400 ? "failed"
    : entry.continuity?.state ?? entry.responseState ?? "unknown";
  if (entry.hasToolResult) counts.resultRequests = (counts.resultRequests ?? 0) + 1;
  const receipts = entry.continuity?.newReceipts ?? 0;
  if (receipts > 0) counts.receipts = (counts.receipts ?? 0) + receipts;
  counts[state] = (counts[state] ?? 0) + 1;
  // Handoff and stop do not spend a generation. Only count gateway continuations.
  const trace = entry.sanitizations.find(a => a.continuation?.extra)?.continuation;
  if (trace) {
    counts.rescueAttempts = (counts.rescueAttempts ?? 0) + 1;
    const result = entry.statusCode >= 400 || trace.outcome === "failed" || trace.outcome === "cancelled"
      ? "rescueFailed" : state === "answer" ? "rescueAnswers" : state === "tool" ? "rescueTools" : "rescueIncomplete";
    counts[result] = (counts[result] ?? 0) + 1;
    if (entry.totalMs >= 30_000) counts.rescueSlow = (counts.rescueSlow ?? 0) + 1;
  }
  // Audit counts overlap with the response state. Count requests, not rejected calls.
  if (entry.sanitizations.some(a => a.rule === "tool_arguments_missing")) {
    counts.toolRejected = (counts.toolRejected ?? 0) + 1;
  }
  if (entry.sanitizations.some(a => a.rule === "tool_arguments_retry")) {
    counts.toolRetried = (counts.toolRetried ?? 0) + 1;
    if (state === "tool") counts.correctedTool = (counts.correctedTool ?? 0) + 1;
  }
}

function mergeOutcomes(total: UsageOutcomes, values?: UsageOutcomes) {
  if (!values) return;
  for (const key of Object.keys(values) as Outcome[]) {
    total[key] = (total[key] ?? 0) + (values[key] ?? 0);
  }
}

export interface DailyModelStats {
  outcomes?: UsageOutcomes;
  firstOutputSamples?: number;
  firstOutputTotalMs?: number;
  requests: number;
  tokens: number;
  errors: number;
  totalLatencyMs: number;
}

/** Local Dispatch usage already included in requests and totalTokens. */
interface DispatchUsage {
  dispatchRequests?: number;
  dispatchTokens?: number;
  /** Requests without a measured token count. dispatchTokens only sums known usage. */
  dispatchUnknownUsage?: number;
}

export interface DailyUsageBucket extends DispatchUsage {
  date: string; // YYYY-MM-DD (local time)
  requests: number;
  success: number;
  errors: number;
  failovers: number;
  promptTokens: number;
  cachedTokens?: number;
  completionTokens: number;
  totalTokens: number;
  outcomes?: UsageOutcomes;
  partialUsageRequests?: number;
  totalLatencyMs: number;
  models: Record<string, DailyModelStats>;
  fixes: Record<string, number>;
}

interface UsageStatsFile {
  version: 1;
  days: Record<string, DailyUsageBucket>;
}

export interface AggregatedUsageStats extends DispatchUsage {
  period: StatsPeriod;
  requests: number;
  success: number;
  errors: number;
  failovers: number;
  promptTokens: number;
  cachedTokens: number;
  cacheHitRate: number;
  completionTokens: number;
  totalTokens: number;
  outcomes?: UsageOutcomes;
  partialUsageRequests?: number;
  avgLatencyMs: number;
  avgFirstOutputMs?: number;
  firstOutputSamples?: number;
  totalFixes: number;
  fixes: Record<string, number>;
  models: Array<{
    model: string;
    outcomes?: UsageOutcomes;
    firstOutputSamples?: number;
    avgFirstOutputMs?: number;
    requests: number;
    tokens: number;
    errors: number;
    avgLatencyMs: number;
  }>;
  daily: Array<{
    date: string;
    requests: number;
    tokens: number;
    fixes: number;
  }>;
}

function localDateKey(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** Rolling local calendar days, including today. The next local midnight is exclusive. */
export function statsWindow(period: StatsPeriod, now = new Date()): { fromMs: number; toMs: number } {
  const previous = { day: 0, week: 6, month: 29, year: 364 }[period];
  const midnight = (offset: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset).getTime();
  return { fromMs: midnight(-previous), toMs: midnight(1) };
}

function emptyBucket(date: string): DailyUsageBucket {
  return {
    date,
    requests: 0,
    success: 0,
    errors: 0,
    failovers: 0,
    promptTokens: 0,
    cachedTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    totalLatencyMs: 0,
    models: {},
    fixes: {},
  };
}

/**
 * Lightweight local-only aggregated usage & sanitizer protection tracker.
 * Stores ZERO prompt/response content — only numeric counters per day/model/rule.
 */
export class UsageStatsStore {
  private readonly filePath: string;
  private state: UsageStatsFile;

  constructor(dataDir: string) {
    this.filePath = join(dataDir, "usage-stats.json");
    this.state = this.load();
  }

  private load(): UsageStatsFile {
    try {
      const parsed = object(JSON.parse(readFileSync(this.filePath, "utf8")));
      if (parsed.version === 1 && parsed.days && typeof parsed.days === "object" && !Array.isArray(parsed.days)) {
        return { version: 1, days: parsed.days as Record<string, DailyUsageBucket> };
      }
    } catch (error) {
      if (!isMissing(error)) {
        // Corrupt stats file never blocks gateway startup.
      }
    }
    return { version: 1, days: {} };
  }

  private save(): void {
    // Keep at most 400 recent days to bound file size cleanly.
    const keys = Object.keys(this.state.days).sort();
    if (keys.length > 400) {
      for (const old of keys.slice(0, keys.length - 400)) delete this.state.days[old];
    }
    try {
      atomicWrite(this.filePath, jsonText(this.state));
    } catch {
      // Telemetry write failure must never disrupt live proxying.
    }
  }

  record(entry: InspectorRecord): void {
    const dayKey = localDateKey(new Date(entry.timestamp || Date.now()));
    const bucket = this.state.days[dayKey] ?? (this.state.days[dayKey] = emptyBucket(dayKey));
    bucket.requests += 1;
    const outcomes: UsageOutcomes = bucket.outcomes ??= {};
    recordOutcome(outcomes, entry);
    // Rate limits can precede a successful failover. Do not blame the final model.
    if (entry.sanitizations.some(a => a.rule === "rate_limited")) {
      outcomes.rateLimited = (outcomes.rateLimited ?? 0) + 1;
    }
    if (entry.sanitizations.some(a => a.rule === "rate_limit_skipped")) {
      outcomes.cooldownSkipped = (outcomes.cooldownSkipped ?? 0) + 1;
    }
    if (entry.sanitizations.some(a => a.continuation?.usageComplete === false || a.rule === "tool_arguments_retry")) {
      bucket.partialUsageRequests = (bucket.partialUsageRequests ?? 0) + 1;
    }
    const ok = entry.statusCode >= 200 && entry.statusCode < 400;
    if (ok) bucket.success += 1;
    else bucket.errors += 1;
    bucket.failovers += entry.failoverAttempts.length;
    const prompt = entry.usage?.promptTokenCount ?? 0;
    const cached = entry.usage?.cachedContentTokenCount ?? 0;
    const completion = entry.usage?.candidatesTokenCount ?? 0;
    const total = entry.usage?.totalTokenCount ?? (prompt + completion);
    bucket.promptTokens += prompt;
    bucket.cachedTokens = (bucket.cachedTokens ?? 0) + cached;
    bucket.completionTokens += completion;
    bucket.totalTokens += total;
    if (entry.source === "dispatch") {
      bucket.dispatchRequests = (bucket.dispatchRequests ?? 0) + 1;
      bucket.dispatchTokens = (bucket.dispatchTokens ?? 0) + total;
      if (!entry.usage) bucket.dispatchUnknownUsage = (bucket.dispatchUnknownUsage ?? 0) + 1;
    }
    const latency = Math.max(0, Math.round(entry.totalMs || 0));
    bucket.totalLatencyMs += latency;

    const modelKey = entry.targetModel || entry.slotId || "unknown";
    // A provider can name a model "__proto__" or "constructor". Treat it as plain data.
    if (!Object.hasOwn(bucket.models, modelKey)) {
      Object.defineProperty(bucket.models, modelKey, { enumerable: true, configurable: true, writable: true,
        value: { requests: 0, tokens: 0, errors: 0, totalLatencyMs: 0 } });
    }
    const m = bucket.models[modelKey]!;
    recordOutcome(m.outcomes ??= {}, entry);
    if (entry.firstOutputMs !== undefined && Number.isFinite(entry.firstOutputMs) && entry.firstOutputMs >= 0) {
      m.firstOutputSamples = (m.firstOutputSamples ?? 0) + 1;
      m.firstOutputTotalMs = (m.firstOutputTotalMs ?? 0) + entry.firstOutputMs;
    }
    m.requests += 1;
    m.tokens += total;
    if (!ok) m.errors += 1;
    m.totalLatencyMs += latency;

    for (const audit of entry.sanitizations) {
      const weight = typeof audit.count === "number" && audit.count > 0 ? audit.count : 1;
      bucket.fixes[audit.rule] = (bucket.fixes[audit.rule] ?? 0) + weight;
    }

    this.save();
  }

  // Called only on the ring's handoff → unconfirmed transition. Never add a second request.
  markUnconfirmed(record: InspectorRecord): void {
    if (record.continuity?.state !== "unconfirmed") return;
    const day = this.state.days[localDateKey(new Date(record.timestamp))];
    const model = day?.models[record.targetModel || record.slotId || "unknown"];
    if (!day?.outcomes?.handoff || !model?.outcomes?.handoff) return;
    for (const counts of [day.outcomes, model.outcomes]) {
      counts.handoff = (counts.handoff ?? 1) - 1;
      counts.unconfirmed = (counts.unconfirmed ?? 0) + 1;
    }
    this.save();
  }

  clear(): void {
    this.state = { version: 1, days: {} };
    this.save();
  }

  query(period: StatsPeriod): AggregatedUsageStats {
    const { fromMs, toMs } = statsWindow(period);
    const firstDay = localDateKey(new Date(fromMs));
    const afterLastDay = localDateKey(new Date(toMs));
    const matching = Object.values(this.state.days)
      .filter(b => b.date >= firstDay && b.date < afterLastDay)
      .sort((a, b) => a.date.localeCompare(b.date));

    let requests = 0;
    let success = 0;
    let errors = 0;
    let failovers = 0;
    let promptTokens = 0;
    let cachedTokens = 0;
    let completionTokens = 0;
    let totalTokens = 0;
    let dispatchRequests = 0;
    let dispatchTokens = 0;
    let dispatchUnknownUsage = 0;
    let totalLatencyMs = 0;
    const fixes: Record<string, number> = {};
    const outcomes: UsageOutcomes = {};
    const modelMap = new Map<string, DailyModelStats>();
    const daily: AggregatedUsageStats["daily"] = [];

    for (const b of matching) {
      requests += b.requests;
      mergeOutcomes(outcomes, b.outcomes);
      success += b.success;
      errors += b.errors;
      failovers += b.failovers;
      promptTokens += b.promptTokens;
      cachedTokens += b.cachedTokens ?? 0;
      completionTokens += b.completionTokens;
      totalTokens += b.totalTokens;
      dispatchRequests += b.dispatchRequests ?? 0;
      dispatchTokens += b.dispatchTokens ?? 0;
      dispatchUnknownUsage += b.dispatchUnknownUsage ?? 0;
      totalLatencyMs += b.totalLatencyMs;
      let dayFixes = 0;
      for (const [rule, count] of Object.entries(b.fixes)) {
        fixes[rule] = (fixes[rule] ?? 0) + count;
        dayFixes += count;
      }
      for (const [model, ms] of Object.entries(b.models)) {
        const cur = modelMap.get(model) ?? { requests: 0, tokens: 0, errors: 0, totalLatencyMs: 0 };
        if (ms.outcomes) mergeOutcomes(cur.outcomes ??= {}, ms.outcomes);
        cur.firstOutputSamples = (cur.firstOutputSamples ?? 0) + (ms.firstOutputSamples ?? 0);
        cur.firstOutputTotalMs = (cur.firstOutputTotalMs ?? 0) + (ms.firstOutputTotalMs ?? 0);
        cur.requests += ms.requests;
        cur.tokens += ms.tokens;
        cur.errors += ms.errors;
        cur.totalLatencyMs += ms.totalLatencyMs;
        modelMap.set(model, cur);
      }
      daily.push({ date: b.date, requests: b.requests, tokens: b.totalTokens, fixes: dayFixes });
    }

    const totalFixes = Object.values(fixes).reduce((sum, n) => sum + n, 0);
    let firstOutputSamples = 0, firstOutputTotalMs = 0;
    for (const model of modelMap.values()) {
      firstOutputSamples += model.firstOutputSamples ?? 0;
      firstOutputTotalMs += model.firstOutputTotalMs ?? 0;
    }
    const models = [...modelMap.entries()]
      .map(([model, ms]) => ({
        model,
        ...(ms.outcomes ? { outcomes: ms.outcomes } : {}),
        ...(ms.firstOutputSamples ? { firstOutputSamples: ms.firstOutputSamples,
          avgFirstOutputMs: Math.round((ms.firstOutputTotalMs ?? 0) / ms.firstOutputSamples) } : {}),
        requests: ms.requests,
        tokens: ms.tokens,
        errors: ms.errors,
        avgLatencyMs: ms.requests ? Math.round(ms.totalLatencyMs / ms.requests) : 0,
      }))
      .sort((a, b) => b.tokens - a.tokens || b.requests - a.requests);

    return {
      period,
      outcomes: Object.keys(outcomes).length ? outcomes : undefined,
      requests,
      success,
      errors,
      failovers,
      promptTokens,
      cachedTokens,
      cacheHitRate: promptTokens > 0 ? Math.min(100, Math.round((cachedTokens / promptTokens) * 100)) : 0,
      completionTokens,
      totalTokens,
      ...(dispatchRequests ? { dispatchRequests, dispatchTokens } : {}),
      ...(dispatchUnknownUsage ? { dispatchUnknownUsage } : {}),
      partialUsageRequests: matching.reduce((sum, day) => sum + (day.partialUsageRequests ?? 0), 0),
      ...(firstOutputSamples ? { firstOutputSamples, avgFirstOutputMs: Math.round(firstOutputTotalMs / firstOutputSamples) } : {}),
      avgLatencyMs: requests ? Math.round(totalLatencyMs / requests) : 0,
      totalFixes,
      fixes,
      models,
      daily,
    };
  }
}
