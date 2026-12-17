import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RequestHistory } from "../src/inspector/request-history.js";
import type { InspectorRecord } from "../src/types.js";

function makeRecord(overrides: Partial<Record<string, unknown>> = {}): InspectorRecord {
  const base = {
    id: "req-1",
    timestamp: new Date("2024-01-01T00:00:00.000Z").toISOString(),
    slotId: "slot-a",
    upstreamId: "up-1",
    targetModel: "gpt-4o",
    statusCode: 200,
    totalMs: 123,
    failoverAttempts: [],
    usage: { totalTokenCount: 42 },
    errorMessage: "SECRET should not persist",
    inboundSummary: "SENSITIVE payload",
    requestBody: { password: "hunter2" },
  };
  return { ...base, ...overrides } as unknown as InspectorRecord;
}

describe("RequestHistory", () => {
  let dir: string;
  let nowMs: number;
  const now = (): number => nowMs;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "rh-"));
    nowMs = Date.parse("2024-01-05T00:00:00.000Z");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("starts disabled with days=0 and stores nothing", () => {
    const h = new RequestHistory(dir, now);
    expect(h.list()).toEqual({ days: 0, entries: [] });
    h.record(makeRecord());
    expect(h.list().entries).toHaveLength(0);
    expect(existsSync(join(dir, "request-history.json"))).toBe(false);
  });

  it("configure accepts only 0,1,7,30 and 0 deletes files", () => {
    const h = new RequestHistory(dir, now);
    expect(() => h.configure(3)).toThrow();
    expect(h.list().days).toBe(0);
    h.configure(1);
    expect(h.list().days).toBe(1);
    h.record(makeRecord());
    expect(existsSync(join(dir, "request-history.json"))).toBe(true);
    h.configure(0);
    expect(h.list().days).toBe(0);
    expect(h.list().entries).toHaveLength(0);
    expect(existsSync(join(dir, "request-history.json"))).toBe(false);
  });

  it("persists only allowlisted fields and masks secrets", () => {
    const h = new RequestHistory(dir, now);
    h.configure(7);
    h.record(
      makeRecord({
        id: "r-1",
        slotId: "slot-very-long-name?token=secret123",
        upstreamId: "up?key=abc",
        targetModel: "m" + "x".repeat(500),
        usage: { totalTokenCount: 100 },
        failoverAttempts: [{}, {}, {}],
      }),
    );
    const raw = readFileSync(join(dir, "request-history.json"), "utf8");
    expect(raw).not.toContain("SECRET");
    expect(raw).not.toContain("SENSITIVE");
    expect(raw).not.toContain("hunter2");
    expect(raw).toContain("***");
    const parsed = JSON.parse(raw) as { entries: Array<Record<string, unknown>> };
    expect(parsed.entries).toHaveLength(1);
    const entry = parsed.entries[0]!;
    expect(entry).not.toHaveProperty("errorMessage");
    expect(entry).not.toHaveProperty("inboundSummary");
    expect(entry).not.toHaveProperty("requestBody");
    expect(entry["failovers"]).toBe(3);
    expect(entry["tokens"]).toBe(100);
    expect((entry["targetModel"] as string).length).toBeLessThanOrEqual(128);
  });

  it("is idempotent by id", () => {
    const h = new RequestHistory(dir, now);
    h.configure(7);
    const r = makeRecord({ id: "same-id" });
    h.record(r);
    expect(h.list().entries).toHaveLength(1);
    h.record(r);
    expect(h.list().entries).toHaveLength(1);
  });

  it("lists newest-first", () => {
    const h = new RequestHistory(dir, now);
    h.configure(30);
    h.record(makeRecord({ id: "a", timestamp: "2024-01-01T00:00:00.000Z" }));
    h.record(makeRecord({ id: "b", timestamp: "2024-01-03T00:00:00.000Z" }));
    h.record(makeRecord({ id: "c", timestamp: "2024-01-02T00:00:00.000Z" }));
    const list = h.list();
    expect(list.entries.map((e) => e.id)).toEqual(["b", "c", "a"]);
  });

  it("prunes by retention window", () => {
    const h = new RequestHistory(dir, now);
    h.configure(1);
    nowMs = Date.parse("2024-01-10T00:00:00.000Z");
    h.record(makeRecord({ id: "old", timestamp: "2024-01-01T00:00:00.000Z" }));
    h.record(makeRecord({ id: "recent", timestamp: "2024-01-09T12:00:00.000Z" }));
    const list = h.list();
    expect(list.entries.map((e) => e.id)).toEqual(["recent"]);
  });

  it("caps at 2000 items", () => {
    const entries = Array.from({ length: 2050 }, (_, i) => ({
      ...makeRecord(),
      id: "r-" + i,
      timestamp: new Date(nowMs - i * 1000).toISOString(),
      failovers: 0,
    }));
    writeFileSync(join(dir, "request-history.json"), JSON.stringify({ version: 1, days: 30, entries }));
    const h = new RequestHistory(dir, now);
    expect(h.list().entries.length).toBe(2000);
  });

  it("corrupt files are safe", () => {
    writeFileSync(join(dir, "request-history.json"), "not-json{");
    const h = new RequestHistory(dir, now);
    expect(h.list()).toEqual({ days: 0, entries: [] });
    h.configure(1);
    h.record(makeRecord({ timestamp: new Date(nowMs).toISOString() }));
    expect(h.list().entries).toHaveLength(1);
  });

  it("removes expired rows from disk when reducing retention", () => {
    const h = new RequestHistory(dir, now);
    h.configure(7);
    h.record(makeRecord({ id: "old-row" }));
    h.configure(1);
    expect(readFileSync(join(dir, "request-history.json"), "utf8")).not.toContain("old-row");
    expect(new RequestHistory(dir, now).list().entries).toEqual([]);
  });

  it("clear empties entries", () => {
    const h = new RequestHistory(dir, now);
    h.configure(7);
    h.record(makeRecord());
    h.clear();
    expect(h.list().entries).toHaveLength(0);
  });

  it("record is a no-op when disabled", () => {
    const h = new RequestHistory(dir, now);
    h.record(makeRecord());
    expect(h.list().entries).toHaveLength(0);
    expect(existsSync(join(dir, "request-history.json"))).toBe(false);
  });

  it("reloads persisted history from disk", () => {
    const h1 = new RequestHistory(dir, now);
    h1.configure(7);
    h1.record(makeRecord({ id: "persisted" }));
    const h2 = new RequestHistory(dir, now);
    const list = h2.list();
    expect(list.days).toBe(7);
    expect(list.entries.map((e) => e.id)).toContain("persisted");
  });

  it("ignores invalid records without throwing", () => {
    const h = new RequestHistory(dir, now);
    h.configure(7);
    expect(() => h.record({} as unknown as InspectorRecord)).not.toThrow();
    expect(() => h.record(makeRecord({ timestamp: "not-a-date" }))).not.toThrow();
    expect(h.list().entries).toHaveLength(0);
  });
});
