import { describe, it, expect } from "vitest";
import { StreamTiming } from "../src/inspector/stream-timing";

const frame = (parts: unknown[], finishReason?: string) =>
  "data: " + JSON.stringify({ candidates: [{ content: { parts }, finishReason }] }) + "\n\n";

const text = (t: string) => ({ text: t });
const thought = (t: string) => ({ text: t, thought: true });
const toolCall = () => ({ functionCall: { name: "x", args: {} } });
const inline = () => ({ inlineData: { mimeType: "image/png", data: "" } });

describe("StreamTiming", () => {
  it("records first visible output excluding thoughts", () => {
    const t = new StreamTiming(0);
    t.observe(frame([thought("hmm")]), 10);
    t.observe(frame([thought("more")]), 20);
    t.observe(frame([text("hi")]), 40);
    t.observe(frame([], "STOP"), 60);
    const r = t.finish(60);
    expect(r.firstOutputMs).toBe(40);
    expect(r.thinkingMs).toBe(30); // 10 → 40
  });

  it("handles stop with no thought", () => {
    const t = new StreamTiming(100);
    t.observe(frame([text("a")]), 110);
    t.observe(frame([text("b")], "STOP"), 130);
    const r = t.finish(130);
    expect(r.firstOutputMs).toBe(10);
    expect(r.thinkingMs).toBeUndefined();
    expect(r.maxIdleMs).toBe(20); // 110→130
  });

  it("ignores binary chunks", () => {
    const t = new StreamTiming(0);
    t.observe(new Uint8Array([1, 2, 3]), 5);
    t.observe(frame([text("x")]), 10);
    const r = t.finish(10);
    expect(r.firstOutputMs).toBe(10);
  });

  it("treats tool call as visible", () => {
    const t = new StreamTiming(0);
    t.observe(frame([thought("t")]), 5);
    t.observe(frame([toolCall()]), 15);
    const r = t.finish(15);
    expect(r.firstOutputMs).toBe(15);
    expect(r.thinkingMs).toBe(10);
  });

  it("treats inlineData as visible", () => {
    const t = new StreamTiming(0);
    t.observe(frame([inline()]), 8);
    const r = t.finish(8);
    expect(r.firstOutputMs).toBe(8);
    expect(r.thinkingMs).toBeUndefined();
  });

  it("tracks max idle gap including end gap, excluding TTFB", () => {
    const t = new StreamTiming(0);
    t.observe(frame([thought("t")]), 5);
    t.observe(frame([text("a")]), 60);
    t.observe(frame([text("b")]), 70);
    t.observe(frame([text("c")]), 120);
    const r = t.finish(200); // end gap 80
    expect(r.maxIdleMs).toBe(80);
  });

  it("ignores malformed chunks and never throws", () => {
    const t = new StreamTiming(0);
    expect(() => {
      t.observe("data: {not json}\n\n", 3);
      t.observe("garbage", 4);
      t.observe(frame([text("ok")]), 10);
    }).not.toThrow();
    const r = t.finish(10);
    expect(r.firstOutputMs).toBe(10);
  });

  it("zero thinking when thought and visible in same chunk", () => {
    const t = new StreamTiming(0);
    t.observe(frame([thought("a"), text("b")]), 25);
    const r = t.finish(25);
    expect(r.firstOutputMs).toBe(25);
    expect(r.thinkingMs).toBe(0);
  });

  it("does not double count after first visible", () => {
    const t = new StreamTiming(0);
    t.observe(frame([text("a")]), 10);
    t.observe(frame([text("b")]), 50);
    const r = t.finish(50);
    expect(r.firstOutputMs).toBe(10);
    expect(r.maxIdleMs).toBe(40);
  });

  it("timeout: stop with only thoughts", () => {
    const t = new StreamTiming(0);
    t.observe(frame([thought("a")]), 10);
    t.observe(frame([thought("b")], "STOP"), 40);
    const r = t.finish(100);
    expect(r.maxIdleMs).toBe(60);
    expect(r.firstOutputMs).toBeUndefined();
    expect(r.thinkingMs).toBe(90);
  });
});
