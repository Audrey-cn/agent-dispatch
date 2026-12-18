import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CapabilityStore, DEFAULT_SANITIZER_FLAGS, ErrorLogStore, statsWindow, UsageStatsStore,
  type InspectorRecord, type UpstreamProfile,
} from "../src/index.js";

describe("v0.3 CapabilityStore & ErrorLogStore", () => {
  it("persists probed capabilities across restarts and preserves manual user overrides", () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-cap-"));
    try {
      const upstream: UpstreamProfile = {
        id: "mimo", name: "Fixture", protocol: "openai", baseUrl: "http://127.0.0.1:1",
        apiKey: "synthetic", sanitizer: DEFAULT_SANITIZER_FLAGS, enabled: true,
      };
      const store1 = new CapabilityStore(dir, "fixture-key", () => upstream);
      const probed = store1.recordProbe({
        upstreamId: "mimo",
        model: "mimo-v2.6-pro[1M]",
        verifiedImageUpstream: upstream,
        supportsTools: true,
        supportsThinking: true,
        respectsThinkingBudget: false,
        supportsPromptCache: true,
        latencyMs: 320,
      });
      expect(probed.model).toBe("mimo-v2.6-pro");
      expect(probed.source).toBe("probe");
      expect(probed.imageEvidence).toBe("verified");
      expect(probed.respectsThinkingBudget).toBe(false);

      // User manually disables thinking on this model
      store1.setManualOverride({ upstreamId: "mimo", model: "mimo-v2.6-pro", supportsThinking: false });

      // Reload from disk (simulating restart) and run another automatic probe
      const store2 = new CapabilityStore(dir, "fixture-key", () => upstream);
      store2.recordProbe({
        upstreamId: "mimo",
        model: "mimo-v2.6-pro",
        supportsTools: true,
        supportsThinking: true,
        latencyMs: 280,
      });
      const after = store2.get("mimo", "mimo-v2.6-pro");
      expect(after?.source).toBe("manual");
      expect(after?.supportsThinking).toBe(false);
      expect(after?.supportsImages).toBe(true);
      expect(store2.imageCapability(upstream, "mimo-v2.6-pro")).toBe(true);
      expect(store2.imageCapability({ ...upstream, apiKey: "different-account" }, "mimo-v2.6-pro")).toBeUndefined();
      expect(store2.imageCapability({ ...upstream, protocol: "anthropic" }, "mimo-v2.6-pro")).toBeUndefined();
      expect(after?.latencyMs).toBe(280);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists only notable/error records in redacted form across restarts", () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-errlog-"));
    try {
      const logs = new ErrorLogStore(dir);
      const baseRecord = request();
      // Normal 200 record should NOT be persisted to error log
      logs.recordIfNotable(baseRecord);
      expect(logs.list()).toHaveLength(0);

      // 429 error record SHOULD be persisted
      logs.recordIfNotable({
        ...baseRecord,
        id: "r2",
        statusCode: 429,
        errorMessage: "Rate limited",
        sanitizations: [{ rule: "transient_retry", detail: "Retried" }],
      });

      const reloaded = new ErrorLogStore(dir);
      expect(reloaded.list()).toHaveLength(1);
      expect(reloaded.list()[0]?.id).toBe("r2");
      expect(reloaded.list()[0]?.statusCode).toBe(429);

      reloaded.clear();
      expect(new ErrorLogStore(dir).list()).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it("keeps legacy vetoes and manual text capabilities while requiring new positive image evidence", () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-cap-legacy-"));
  try {
    const upstream: UpstreamProfile = {
      id: "fixture", name: "Fixture", protocol: "openai", baseUrl: "http://127.0.0.1:1",
      apiKey: "old-account", sanitizer: DEFAULT_SANITIZER_FLAGS, enabled: true,
    };
    const base = { upstreamId: upstream.id, supportsImages: true, supportsTools: true, supportsThinking: false, verifiedAt: "2026-01-01" };
    writeFileSync(join(dir, "capabilities.json"), JSON.stringify({ version: 1, records: {
      "fixture::manual": { ...base, key: "fixture::manual", model: "manual", source: "manual" },
      "fixture::veto": { ...base, key: "fixture::veto", model: "veto", source: "manual", supportsImages: false },
      "fixture::guessed": { ...base, key: "fixture::guessed", model: "guessed", source: "probe" },
    } }));
    const scopeKey = "legacy-test-scope-key";
    const store = new CapabilityStore(dir, scopeKey, () => upstream);
    expect(store.imageCapability(upstream, "manual")).toBeUndefined();
    expect(store.positiveImageEvidence(upstream, "manual")).toBeUndefined();
    expect(store.get("fixture", "manual")).toMatchObject({
      supportsImages: false, supportsTools: true, supportsThinking: false, source: "manual",
    });
    expect(store.get("fixture", "manual")).not.toHaveProperty("imageEvidence");
    expect(store.imageCapability(upstream, "veto")).toBe(false);
    expect(store.imageCapability(upstream, "guessed")).toBeUndefined();
    expect(store.get("fixture", "guessed")).toMatchObject({ supportsImages: false });
    const replacement = { ...upstream, apiKey: "replacement-account" };
    const reloaded = new CapabilityStore(dir, scopeKey, () => replacement);
    expect(reloaded.imageCapability(replacement, "veto")).toBeUndefined();
    expect(reloaded.get("fixture", "veto")).toMatchObject({ supportsImages: false });
    expect(reloaded.get("fixture", "veto")).not.toHaveProperty("imageScope");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function request(): InspectorRecord {
  return {
    id: "r1",
    timestamp: new Date().toISOString(),
    slotId: "ds",
    upstreamId: "u1",
    upstreamName: "DeepSeek",
    protocol: "openai",
    targetModel: "deepseek-chat",
    isStream: true,
    statusCode: 200,
    totalMs: 120,
    hasImages: false,
    imageCount: 0,
    toolCount: 0,
    sanitizations: [],
    failoverAttempts: [],
  };
}

it("persists timing and counts corrections per request, preferring errors over continuity", () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-outcomes-"));
  try {
    const stats = new UsageStatsStore(dir);
    const record: InspectorRecord = {
      ...request(), firstOutputMs: 64, thinkingMs: 40, maxIdleMs: 30,
      continuity: { id: "trace", state: "tool", receipts: 1, interruptions: 0, resumed: 0, blocked: 0, tokens: 0, usageComplete: false },
      sanitizations: [
        { rule: "tool_arguments_missing", count: 2, detail: "missing" },
        { rule: "tool_arguments_retry", detail: "retry" },
        { rule: "tool_arg_coerced", detail: "alias" },
        { rule: "tool_json_salvaged", detail: "comma" },
      ],
    };
    stats.record(record);
    stats.record({ ...record, statusCode: 499, sanitizations: [] });
    stats.record({ ...record, statusCode: 504, sanitizations: [] });
    stats.record(request());
    expect(new UsageStatsStore(dir).query("week").outcomes).toEqual({
      tool: 1, toolRepaired: 1, toolRetried: 1, toolRejected: 1, correctedTool: 1, cancelled: 1, failed: 1, unknown: 1,
    });
    new ErrorLogStore(dir).recordIfNotable(record);
    expect(new ErrorLogStore(dir).list()[0]).toMatchObject({
      firstOutputMs: 64, thinkingMs: 40, maxIdleMs: 30, continuity: { state: "tool", receipts: 1 },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("preserves legacy usage totals without inventing outcomes for past traffic", () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-legacy-stats-"));
  try {
    new UsageStatsStore(dir).record(request());
    const file = join(dir, "usage-stats.json");
    const legacy = JSON.parse(readFileSync(file, "utf8"));
    for (const date of Object.keys(legacy.days)) delete legacy.days[date].outcomes;
    writeFileSync(file, JSON.stringify(legacy));
    const stats = new UsageStatsStore(dir);
    expect(stats.query("week").outcomes).toBeUndefined();
    stats.record({ ...request(), statusCode: 499 });
    expect(stats.query("week")).toMatchObject({ requests: 2, success: 1, errors: 1, outcomes: { cancelled: 1 } });
    expect(stats.query("week").outcomes?.unknown).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("uses local midnights for all rolling windows, including daylight-saving transitions", () => {
  for (const now of [new Date(2026, 2, 8, 22, 30), new Date(2026, 10, 1, 2, 15)]) {
    const y = now.getFullYear(), m = now.getMonth(), d = now.getDate();
    for (const [period, days] of [["day", 1], ["week", 7], ["month", 30], ["year", 365]] as const) {
      expect(statsWindow(period, now)).toEqual({
        fromMs: new Date(y, m, d + 1 - days).getTime(), toMs: new Date(y, m, d + 1).getTime(),
      });
    }
  }
});

it("counts gateway usage once within the same half-open calendar window", () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-stats-"));
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date(2026, 2, 8, 22, 30));
    const timestamp = (day: number) => new Date(2026, 2, day).toISOString();
    const usage = { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 };
    const ordinary = { ...request(), usage };
    new UsageStatsStore(dir).record(ordinary);
    const stats = new UsageStatsStore(dir);
    const answer = { ...ordinary, isStream: false, responseState: "answer" as const };
    for (const day of [1, 2, 8, 9]) stats.record({ ...answer, id: "day-" + day, timestamp: timestamp(day) });
    stats.record({ ...answer, id: "missing", timestamp: timestamp(7), usage: undefined });
    const reloaded = new UsageStatsStore(dir);
    expect(reloaded.query("day")).toMatchObject({ requests: 2, totalTokens: 6 });
    expect(reloaded.query("week")).toMatchObject({
      requests: 4, totalTokens: 9,
      daily: [{ date: "2026-03-02" }, { date: "2026-03-07" }, { date: "2026-03-08" }],
    });
    expect(reloaded.query("month")).toMatchObject({ requests: 5, totalTokens: 12 });
    reloaded.clear();
    expect(reloaded.query("week").requests).toBe(0);
  } finally {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("weights observed first output samples and separates result requests from new desktop receipts", () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-samples-"));
  try {
    const stats = new UsageStatsStore(dir);
    const trace = { id: "task", state: "answer" as const, receipts: 2, interruptions: 0,
      resumed: 0, blocked: 0, tokens: 0, usageComplete: true };
    const base = { ...request(), targetModel: "alpha", hasToolResult: true };
    stats.record({ ...base, firstOutputMs: 0, continuity: { ...trace, newReceipts: 2 } });
    stats.record({ ...base, firstOutputMs: 60, continuity: { ...trace, newReceipts: 0 } });
    stats.record({ ...base, timestamp: new Date(Date.now() - 86400000).toISOString(),
      firstOutputMs: 90, responseState: "tool" });
    stats.record({ ...base, hasToolResult: false, responseState: "incomplete" });
    stats.record({ ...base, targetModel: "__proto__", statusCode: 504, hasToolResult: false });
    const result = new UsageStatsStore(dir).query("week");
    expect(result).toMatchObject({ firstOutputSamples: 3, avgFirstOutputMs: 50 });
    expect(result.models.find(m => m.model === "alpha")).toMatchObject({
      requests: 4, firstOutputSamples: 3, avgFirstOutputMs: 50,
      outcomes: { answer: 2, tool: 1, incomplete: 1, receipts: 2, resultRequests: 3 },
    });
    expect(result.models.find(m => m.model === "__proto__")?.outcomes).toEqual({ failed: 1 });
    expect(result.outcomes?.receipts).toBe(2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("reclassifies unconfirmed handoffs once without billing another request", async () => {
  const { InspectorRingBuffer } = await import("../src/inspector/ring-buffer.js");
  const dir = mkdtempSync(join(tmpdir(), "dispatch-handoff-"));
  try {
    const stats = new UsageStatsStore(dir);
    const ring = new InspectorRingBuffer();
    const record: InspectorRecord = { ...request(), continuity: { state: "handoff", id: "test",
      receipts: 0, resumed: 0, blocked: 0, tokens: 0, interruptions: 1, usageComplete: true } };
    ring.push(record);
    stats.record(record);
    stats.markUnconfirmed(ring.unconfirmed(record.id)!);
    expect(ring.unconfirmed(record.id)).toBeUndefined();
    const result = new UsageStatsStore(dir).query("day");
    expect(result).toMatchObject({ requests: 1, outcomes: { handoff: 0, unconfirmed: 1 } });
    expect(result.models[0]?.outcomes).toEqual(result.outcomes);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("separates upstream throttling from cooldown skips and tracks actual continuation outcomes", () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-rescues-"));
  try {
    const stats = new UsageStatsStore(dir);
    const record: InspectorRecord = {
      ...request(), totalMs: 30_000, responseState: "answer",
      sanitizations: [
        { rule: "rate_limited", detail: "429" }, { rule: "rate_limited", detail: "429" },
        { rule: "rate_limit_skipped", detail: "cooldown" },
        { rule: "thinking_runaway_rescued", detail: "continued", continuation: {
          trigger: "thought_limit", action: "limited", outcome: "answer", elapsedMs: 100, extra: 1,
          usageComplete: false, chars: 16_000, tools: 0,
        } },
      ],
    };
    stats.record(record);
    const logs = new ErrorLogStore(dir);
    logs.recordIfNotable({ ...record, sanitizations: record.sanitizations.slice(0, 2) });
    logs.recordIfNotable({ ...record, statusCode: 429, retryAfterSeconds: 60 });
    const persisted = new ErrorLogStore(dir).list();
    expect(persisted).toHaveLength(2);
    expect(persisted.find(r => r.statusCode === 429)?.retryAfterSeconds).toBe(60);
    const rescue = record.sanitizations.slice(-1);
    stats.record({ ...record, sanitizations: rescue, totalMs: 100, statusCode: 429 });
    stats.record({ ...record, sanitizations: rescue, totalMs: 100, responseState: "incomplete" });
    stats.record({ ...record, sanitizations: [{ rule: "desktop_handoff", detail: "returned to client" }] });
    const result = new UsageStatsStore(dir).query("day");
    expect(result.outcomes).toMatchObject({ rateLimited: 1, cooldownSkipped: 1,
      rescueAttempts: 3, rescueAnswers: 1, rescueSlow: 1, rescueFailed: 1, rescueIncomplete: 1 });
    expect(result.models[0]?.outcomes?.rescueAttempts).toBe(3);
    expect(result.models[0]?.outcomes?.rateLimited).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("redacts credentials and local paths in system error log entries", () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-system-errors-"));
  try {
    const logs = new ErrorLogStore(dir);
    logs.recordSystemError(
      "client-sync",
      "Bearer secret-token at /Users/alice/project token=abc https://user:pass@example.test",
    );
    const entry = new ErrorLogStore(dir).list()[0];
    expect(entry?.id.startsWith("system-")).toBe(true);
    expect(entry?.errorMessage).not.toContain("secret-token");
    expect(entry?.errorMessage).not.toContain("token=abc");
    expect(entry?.errorMessage).not.toContain("/Users/alice");
    expect(entry?.errorMessage).not.toContain("user:pass");
    expect(entry?.errorMessage).toContain("[redacted]");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
