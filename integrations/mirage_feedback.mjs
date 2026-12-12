// Executed by mirage_feedback.py in a private directory containing only source copies.
import { strict as assert } from "node:assert";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";

assert.equal(process.env.MIRAGE_FIXTURE_DIR, process.cwd());
const mode = process.argv[2];
assert.ok(mode === "legacy" || mode === "outcomes");
for (const module of ["config/atomic", "inspector/usage-stats"]) {
  writeFileSync(module + ".js", stripTypeScriptTypes(readFileSync(module + ".ts", "utf8")), { flag: "wx" });
}
writeFileSync("package.json", '{"type":"module"}', { flag: "wx" });
const { UsageStatsStore } = await import("./inspector/usage-stats.js");

const file = "fixture/usage-stats.json";
const date = "2026-01-15";
const timestamp = date + "T12:00:00.000Z";
const base = {
  timestamp, targetModel: "synthetic-model", slotId: "fixture", protocol: "openai",
  upstreamId: "fixture", upstreamName: "fixture", statusCode: 200, totalMs: 10,
  hasImages: false, imageCount: 0, toolCount: 0, isStream: false,
  sanitizations: [], failoverAttempts: [], responseState: "answer",
};
let store = new UsageStatsStore("fixture");
for (let i = 0; i < 30; i++) {
  store.record({ ...base, id: "legacy-" + i });
  if (i === 18) copyFileSync(file, "small.json");
}
const legacy = JSON.parse(readFileSync(file, "utf8"));
if (mode === "legacy") {
  assert.equal(legacy.days[date].outcomes, undefined);
  copyFileSync(file, "legacy.json");
  for (let i = 0; i < 10; i++) store.record({ ...base, statusCode: 429, id: "error-" + i });
  copyFileSync(file, "partial.json");
  process.exit(0);
}
// Reproduce a pre-outcomes bucket, then resume recording on the same day.
assert.equal(legacy.days[date].outcomes.answer, 30);
delete legacy.days[date].outcomes;
delete legacy.days[date].models[base.targetModel].outcomes;
writeFileSync(file, JSON.stringify(legacy));
copyFileSync(file, "legacy.json");
store = new UsageStatsStore("fixture");

for (let i = 0; i < 40; i++) {
  const sanitizations = [];
  const statusCode = i < 5 ? 499 : i < 10 ? 429 : 200;
  const totalMs = i < 5 ? 30000 : 100;
  if (i < 16) {
    // A repeated audit is still a single rate-limited request.
    for (let n = 0; n < 2; n++) sanitizations.push({ rule: "rate_limited", detail: "test" });
  }
  if (i < 4) sanitizations.push({ rule: "rate_limit_skipped", detail: "test" });
  if (i < 20) sanitizations.push({
    rule: "thinking_runaway_rescued", detail: "test",
    continuation: {
      trigger: "thought_time", action: "quick", elapsedMs: totalMs, extra: 1,
      outcome: i < 5 ? "cancelled" : i < 10 ? "failed" : "answer",
      chars: 0, tools: 0, usageComplete: false,
    },
  });
  const id = "current-" + i;
  const receipts = i < 30 ? 3 : 0;
  const continuity = {
    id, state: i < 30 ? "answer" : "handoff", interruptions: 0, resumed: 0,
    receipts, newReceipts: receipts, blocked: 0, tokens: 0, usageComplete: false,
  };
  const entry = {
    ...base, id, statusCode, totalMs, sanitizations, continuity, hasToolResult: i < 30,
    targetModel: i % 2 ? "__proto__" : base.targetModel,
    failoverAttempts: ["a", "b"].map(upstreamId => ({ upstreamId, model: "test", error: "test" })),
  };
  store.record(entry);
  if (i >= 30) store.markUnconfirmed({ ...entry, continuity: { ...continuity, state: "unconfirmed" } });
  if (i === 18) copyFileSync(file, "partial.json");
}
// Inspect the persisted counters, including events that can exceed the request count.
const day = JSON.parse(readFileSync(file, "utf8")).days[date];
assert.equal(day.requests, 70);
assert.equal(day.errors, 10);
assert.equal(day.failovers, 80);
assert.equal(day.fixes.rate_limited, 32);
assert.equal(day.outcomes.receipts, 90);
assert.equal(day.outcomes.rateLimited, 16);
assert.equal(day.outcomes.unconfirmed, 10);
assert.equal(day.outcomes.rescueAttempts, 20);
assert.equal(day.outcomes.rescueFailed, 10);
assert.equal(day.outcomes.rescueSlow, 5);
