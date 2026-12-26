import { describe, expect, it } from "vitest";
import { resolveTaskGuard, ThinkingRunawayGuard } from "../src/sanitizer/thought-guard.js";
import { endsWithToolResult, StreamTiming } from "../src/inspector/stream-timing.js";
import type { GenAIPart, GenAIStreamFrame } from "../src/types.js";

const settings = { baseUrl: "https://shared.invalid", thoughtPolicy: "responsive" as const };
const frame = (parts: GenAIPart[], finishReason?: string): GenAIStreamFrame => ({
  candidates: [{ index: 0, content: { role: "model", parts }, finishReason }],
});
const thought = { thought: true, text: "draft" };
const tool = { functionCall: { name: "read_file", args: {} } };

describe("task-based thought guard", () => {
  it.each(["unseen-model", "mimo-v2.6-pro[1M]", "deepseek-v4-1-flash", "qwen3", "glm-5"])(
    "applies the same task limits to %s", model => {
      const select = (effort: "low" | "medium" | "max", tools: boolean, limit?: number) =>
        resolveTaskGuard(settings, model, effort, tools, limit);
      expect(select("medium", true, 8192)).toMatchObject({ maxThoughtChars: 28000, maxThoughtMs: 120000 });
      expect(select("low", true, 8192)).toMatchObject({ maxThoughtChars: 16000, maxThoughtMs: 60000 });
      expect(select("low", false, 32768).maxThoughtChars).toBe(16000);
      expect(select("medium", false, 4096).maxThoughtChars).toBe(16000);
      expect(select("medium", false, 8192).maxThoughtChars).toBe(28000);
      expect(select("max", true, 8192)).toMatchObject({ maxThoughtChars: 28000, maxThoughtMs: 120000 });
      expect(select("max", false, 16384).maxThoughtChars).toBe(28000);
      expect(select("max", true).maxThoughtChars).toBe(28000);
      expect(select("max", true, 16384)).toMatchObject({ maxThoughtChars: 56000, maxThoughtMs: 180000 });
    });

  it("retains strict limits, manual overrides including zero, and existing defaults", () => {
    expect(resolveTaskGuard(settings, "doubao", "high", true, 32768)).toEqual({
      maxThoughtChars: 12000, maxThoughtMs: 60000, streamIdleTimeoutMs: 35000,
    });
    for (const n of [0, 15000, 70000]) {
      expect(resolveTaskGuard({ ...settings, maxThoughtChars: n, streamIdleTimeoutMs: 0 }, "test"))
        .toEqual({ maxThoughtChars: n, streamIdleTimeoutMs: 0, maxThoughtMs: undefined });
    }
    expect(resolveTaskGuard({ baseUrl: "" }, "test", "low", true))
      .toEqual({ maxThoughtChars: 28000, streamIdleTimeoutMs: 60000, maxThoughtMs: undefined });
  });

  it("measures elapsed thinking from the first thought, not from connection time", () => {
    const guard = new ThinkingRunawayGuard({ maxThoughtMs: 60_000 });
    expect(guard.observeFrame(frame([]), 0)).toBeUndefined();
    expect(guard.observeFrame(frame([thought]), 90000)).toBeUndefined();
    expect(guard.observeFrame(frame([thought]), 149999)).toBeUndefined();
    expect(guard.observeFrame(frame([thought]), 150000)).toBe("thought_time");
  });

  it.each([tool, { text: "ok" }])("never interrupts delivery on the time boundary", output => {
    const guard = new ThinkingRunawayGuard({ maxThoughtMs: 10 });
    guard.observeFrame(frame([thought]), 0);
    expect(guard.observeFrame(frame([thought, output]), 10)).toBeUndefined();
    expect(guard.observeFrame(frame([thought]), 20)).toBeUndefined();
  });
});

describe("observable model output", () => {
  it("counts only requests whose last turn supplies a result, including error results", () => {
    const result = { role: "user", parts: [{ functionResponse: { name: "read_file", response: { error: true } } }] };
    expect(endsWithToolResult({ contents: [result] })).toBe(true);
    expect(endsWithToolResult({ contents: [result, { role: "user", parts: [{ text: "next" }] }] })).toBe(false);
    expect(endsWithToolResult({ contents: [] })).toBe(false);
  });
  it("uses the terminal state, not first output or transport status", () => {
    for (const [reason, state] of [["STOP", "tool"], ["MAX_TOKENS", "incomplete"], [undefined, "incomplete"]]) {
      const tracker = new StreamTiming(0);
      tracker.observeFrame(frame([{text:"progress"}]), 10);
      tracker.observe(Buffer.from("data: " + JSON.stringify(frame([tool], reason))), 20);
      expect(tracker.finish(25)).toMatchObject({ firstOutputMs: 10, responseState: state });
    }
    const tracker = new StreamTiming(0);
    tracker.observeFrame(frame([thought], "STOP"), 30);
    expect(tracker.finish(40).responseState).toBe("incomplete");
    expect(tracker.finish(40).firstOutputMs).toBeUndefined();
  });
});
