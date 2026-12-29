import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageBudgetStore } from "../src/inspector/usage-budget.js";
import type { UsageCall } from "../src/inspector/usage-budget-types.js";
import { DEFAULT_SANITIZER_FLAGS, type RoutesConfig, type UpstreamProfile } from "../src/types.js";
import { describe, expect, it } from "vitest";
import { estimateReferenceUsd, lookupBuiltinModelPrice } from "../src/inspector/builtin-pricing.js";

describe("builtin reference pricing", () => {
  it("matches exact catalog ids and keeps the canonical id on the result", () => {
    expect(lookupBuiltinModelPrice("kimi-k3")).toMatchObject({ modelId: "kimi-k3", input: 3, output: 15, cached: 0.3 });
    expect(lookupBuiltinModelPrice("claude-opus-5-5")).toMatchObject({ modelId: "claude-opus-5-5", input: 4, output: 20, cached: 0.2 });
    expect(lookupBuiltinModelPrice("claude-sonnet-4-6")).toMatchObject({ modelId: "claude-sonnet-4-6", input: 3, output: 15, cached: 0.3 });
    expect(lookupBuiltinModelPrice("claude-opus-4-6")).toMatchObject({ modelId: "claude-opus-4-6", input: 5, output: 25, cached: 0.5 });
    expect(lookupBuiltinModelPrice("qwen4-max")).toMatchObject({ modelId: "qwen4-max", input: 1.413, output: 4.24, cached: 0.071 });
  });

  it("normalizes namespaces, context and effort suffixes, and dot/hyphen variants", () => {
    expect(lookupBuiltinModelPrice("openai/gpt-6.2-sol")).toMatchObject({ modelId: "gpt-6.2-sol", input: 2, output: 10 });
    expect(lookupBuiltinModelPrice("anthropic/claude-sonnet-4.6[1m]@effort-high")).toMatchObject({
      modelId: "claude-sonnet-4-6", input: 3, output: 15, cached: 0.3,
    });
    expect(lookupBuiltinModelPrice("claude-opus-4.6-max")).toMatchObject({
      modelId: "claude-opus-4-6", input: 5, output: 25, cached: 0.5,
    });
    expect(lookupBuiltinModelPrice("anthropic/claude-sonnet-5.6[1m]")).toMatchObject({ modelId: "claude-sonnet-5-6", input: 2, output: 10, cached: 0.1 });
    expect(lookupBuiltinModelPrice("claude-opus-5.6")).toMatchObject({ modelId: "claude-opus-5-6", input: 4, output: 20 });
    expect(lookupBuiltinModelPrice("gemini-4-neon-high")).toMatchObject({ modelId: "gemini-4-neon", input: 3, output: 15 });
    expect(lookupBuiltinModelPrice("gemini-4-neon@effort-xhigh")).toMatchObject({ modelId: "gemini-4-neon" });
    expect(lookupBuiltinModelPrice("deepseek-v4-1-flash-economy-261214")).toMatchObject({
      modelId: "deepseek-v4-1-flash-economy", input: 0.3, output: 1.2, cached: 0.006,
    });
    expect(lookupBuiltinModelPrice("deepseek-v4.1-flash")).toMatchObject({ modelId: "deepseek-v4-1-flash", input: 0.3 });
  });

  it("never matches unknown or lookalike strings", () => {
    for (const id of ["same", "rescue", "other", "resolved", "active", "unknown-local-model", "custom-local", "o4-mini", "gpt-5-mini"]) {
      expect(lookupBuiltinModelPrice(id)).toBeUndefined();
      expect(estimateReferenceUsd(id, { promptTokenCount: 1, candidatesTokenCount: 1 })).toBeUndefined();
    }
  });

  it("prices cached tokens at the cache-read rate, cache creations at 1.25x input, and honors costMultiplier", () => {
    const estimate = estimateReferenceUsd("claude-sonnet-5-5",
      { promptTokenCount: 1_000_000, candidatesTokenCount: 100_000, cachedContentTokenCount: 500_000 })!;
    // 500k uncached input @2 + 500k cached @0.1 + 100k output @10
    expect(estimate.usd).toBeCloseTo(2.05, 10);
    expect(estimate).toMatchObject({ modelId: "claude-sonnet-5-5", input: 2, output: 10, cached: 0.1 });
    expect(estimate.tier).toBeUndefined();
    expect(estimateReferenceUsd("claude-sonnet-5-5",
      { promptTokenCount: 1_000_000, candidatesTokenCount: 100_000, cachedContentTokenCount: 500_000 },
      { costMultiplier: 2 })!.usd).toBeCloseTo(4.1, 10);

    const withWriteCache = estimateReferenceUsd("claude-sonnet-4-6", {
      promptTokenCount: 1_000_000,
      candidatesTokenCount: 0,
      cachedContentTokenCount: 200_000,
      cacheCreationInputTokenCount: 400_000,
    })!;
    // 400k uncached @3 (=1.2) + 200k cached @0.3 (=0.06) + 400k cache_create @3*1.25 (=1.5) = 2.76
    expect(withWriteCache.usd).toBeCloseTo(2.76, 10);
  });

  it("doubles DeepSeek V4 rates in its peak hours", () => {
    const peakTs = "2026-12-21T14:00:00+08:00"; // a Monday
    const offPeakTs = "2026-12-21T02:00:00+08:00";
    const usage = { promptTokenCount: 1_000_000, candidatesTokenCount: 20_000, cachedContentTokenCount: 900_000 };
    const peak = estimateReferenceUsd("deepseek-v4-pro", usage, { timestamp: peakTs })!;
    expect(peak).toMatchObject({ tier: "peak", input: 1.32, output: 3.96, cached: 0.044 });
    expect(peak.usd).toBeCloseTo(0.2508, 10);
    const offPeak = estimateReferenceUsd("deepseek-v4-pro", usage, { timestamp: offPeakTs })!;
    expect(offPeak).toMatchObject({ tier: "off-peak", input: 0.66, output: 1.98, cached: 0.022 });
    expect(offPeak.usd).toBeCloseTo(0.1254, 10);
    expect(lookupBuiltinModelPrice("deepseek-flash", { timestamp: peakTs })).toMatchObject({ input: 0.3, output: 1.2, cached: 0.006 });
    // Prices to fill in for a budget have no time: use the higher rate.
    expect(lookupBuiltinModelPrice("deepseek-flash")).toMatchObject({ tier: "peak", input: 0.3 });
    const flat = lookupBuiltinModelPrice("deepseek-flash", { timestamp: offPeakTs, deepseekPeakPricing: false })!;
    expect(flat).toMatchObject({ input: 0.15 });
    expect(flat.tier).toBeUndefined();
    // Non-DeepSeek models never carry a tier.
    expect(lookupBuiltinModelPrice("kimi-k3", { timestamp: offPeakTs })?.tier).toBeUndefined();
  });

  it.each([
    ["2026-12-21T00:59:59Z", "off-peak"], ["2026-12-21T01:00:00Z", "peak"],
    ["2026-12-21T03:59:59Z", "peak"], ["2026-12-21T04:00:00Z", "off-peak"],
    ["2026-12-21T05:59:59Z", "off-peak"], ["2026-12-21T06:00:00Z", "peak"],
    ["2026-12-21T09:59:59Z", "peak"], ["2026-12-21T10:00:00Z", "off-peak"],
    ["2026-12-25T09:00:00Z", "peak"], // Friday
    ["2026-12-26T02:00:00Z", "off-peak"], ["2026-12-27T07:00:00Z", "off-peak"], // weekend
    ["2026-12-27T23:00:00Z", "off-peak"], // already Monday in Beijing, but 07:00
  ])("puts %s in DeepSeek's %s hours", (timestamp, tier) => {
    expect(lookupBuiltinModelPrice("deepseek-flash", { timestamp })?.tier).toBe(tier);
  });

  it("prices free models at zero", () => {
    const estimate = estimateReferenceUsd("hy4flash-free", { promptTokenCount: 12_345, candidatesTokenCount: 6_789 })!;
    expect(estimate.usd).toBe(0);
    expect(estimate).toMatchObject({ modelId: "hy4flash-free", input: 0, output: 0, cached: 0 });
  });
});

it("clamps cache reads and uses peak pricing for invalid dates", () => {
  const model = "deepseek-v4-1-flash";
  expect(lookupBuiltinModelPrice(model, { timestamp: "invalid" })?.tier).toBe("peak");
  const usage = { promptTokenCount: 100, candidatesTokenCount: 10 };
  for (const [raw, capped] of [[-1, 0], [120, 100]]) {
    expect(estimateReferenceUsd(model, { ...usage, cachedContentTokenCount: raw }))
      .toEqual(estimateReferenceUsd(model, { ...usage, cachedContentTokenCount: capped }));
  }
});

it("persists reference totals without authorizing unpriced calls", () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-reference-"));
  try {
    const model = "kimi-k3";
    const upstream: UpstreamProfile = {
      id: "fixture", name: "Fixture", protocol: "openai", baseUrl: "https://fixture.invalid",
      apiKey: "fixture", enabled: true, sanitizer: DEFAULT_SANITIZER_FLAGS,
    };
    const routes: RoutesConfig = { version: 1, defaultSlotId: "chat", slots: [{
      slotId: "chat", displayName: "Chat", targets: [{ upstreamId: upstream.id, model }],
      supportsImages: false, maxTokens: 8192, maxOutputTokens: 1024,
    }] };
    const calls: UsageCall[] = [];
    const meter = new UsageBudgetStore(dir).meter("chat", 1024, calls);
    const usage = { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 };
    for (let i = 0; i < 2; i++) meter({ upstream, model }, {})(200, usage);
    const ref = estimateReferenceUsd(model, usage)!.usd;
    expect(calls[0]?.referenceUsd).toBe(ref);
    expect(calls[0]?.estimatedUsd).toBeUndefined();
    const store = new UsageBudgetStore(dir);
    const report = store.report("week", routes, [upstream]);
    expect(report.rows[0]).toMatchObject({ priced: 0, unpricedSuccesses: 2, referenceUsd: 2 * ref });
    expect(report.today[0]?.spent).toBeUndefined();
    expect(report.today[0]?.unknown).toBe(true);
    store.update({ revision: report.revision, policy: {
      prices: [], slots: [{ slotId: "chat", dailyLimit: 10, onLimit: "stop" }],
    } });
    expect(() => store.meter("chat", 1024, calls)({ upstream, model }, {})).toThrow(/Missing model price/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
