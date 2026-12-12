import { afterEach, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ResearchStore } from "../../../apps/desktop/src/research";

const week = 604800000;
const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });

function fixture(offset = 0) {
  let now = 2900 * week + offset;
  const dir = mkdtempSync(join(tmpdir(), "mirage-research-"));
  const path = join(dir, "private", "local.sqlite3");
  const file = join(dir, "report.json");
  cleanup.push(() => rmSync(dir, { force: true, recursive: true }));
  function open() {
    const store = new ResearchStore(path, () => now);
    cleanup.push(() => store.close());
    return store;
  }
  const store = open();
  const sample = (hits: number, n = 20) => {
    for (let i = 0; i < n; i++) store.begin()!(i < hits);
  };
  return { store, path, file, open, sample, advance: (ms = week) => now += ms };
}

it("does not create a store when off or accept implicit opt-in", () => {
  const { store, path, file } = fixture();
  expect(store.status()).toEqual({ enabled: false, state: "off" });
  expect(store.begin()).toBeUndefined();
  expect(() => store.choose("true" as unknown as boolean)).toThrow();
  expect(() => store.save("a".repeat(64), file)).toThrow();
  store.choose(false);
  expect(existsSync(path)).toBe(false);
  expect(existsSync(file)).toBe(false);
});

it("does not backfill or reuse a grant after revocation, even across connections", () => {
  const { store, open, path } = fixture();
  const second = open();
  store.choose(true);
  const old = store.begin()!;
  second.choose(false);
  expect(store.begin()).toBeUndefined();
  second.choose(true);
  old(true);
  expect(store.status().sampleSize).toBe(0);
  const fresh = store.begin()!;
  fresh(true);
  fresh(true);
  expect(second.status().sampleSize).toBe(1);
  expect(store.choose(true).sampleSize).toBe(1);
  if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
});

it("previews only a fully consented window and discards unfinished cross-week requests", () => {
  const { store, sample, advance } = fixture(1);
  expect(store.choose(true).nextAt).toBe(2902 * week);
  sample(10);
  expect(store.status().localRate).toBe("40-59%");
  advance(week - 1);
  expect(store.status()).toMatchObject({ state: "collecting", sampleSize: 0 });
  sample(10, 19);
  const late = store.begin()!;
  advance();
  late(true);
  expect(store.status()).toMatchObject({ state: "insufficient", sampleSize: 0 });
  expect(store.status().preview).toBeUndefined();
});

it.each([[4, "suppressed"], [5, "20-39%"], [15, "60-79%"], [16, "suppressed"]] as const)(
  "uses the Feedback Lab band for %i hits out of 20", (hits, rate) => {
    const { store, sample, advance } = fixture();
    store.choose(true);
    sample(hits);
    expect(store.status().localRate).toBe(rate);
    advance();
    expect(JSON.parse(store.status().preview!.json)).toMatchObject({ size: "20-49", rate });
  },
);

it("keeps at most 50 samples and issues only canonical Feedback Lab bytes once", () => {
  const { store, path, sample, advance, open, file } = fixture();
  store.choose(true);
  sample(80, 80);
  expect(store.status().sampleSize).toBe(50);
  advance();
  const preview = store.status().preview!;
  const doc = JSON.parse(preview.json);
  expect(doc).toEqual({
    app: "mirage", metric: "stream-first-pass", period: 2900,
    // Computed independently by feedback_lab.contribution.Question.policy.
    policy_sha256: "1b69e9901414798c9b80853c5dfef358bf20910c6eb5f458431a15ca0b147916",
    rate: "suppressed", report_id: expect.stringMatching(/^[0-9a-f]{32}$/),
    revision: 1, schema: "feedback-lab.contribution/v1", size: "50",
  });
  expect(preview.json).toBe(JSON.stringify(doc, Object.keys(doc).sort()));
  expect(createHash("sha256").update(preview.json).digest("hex")).toBe(preview.sha256);
  store.close();
  const other = open();
  expect(other.status().preview).toEqual(preview);
  expect(() => other.save("f".repeat(64), file)).toThrow();
  expect(existsSync(file)).toBe(false);
  writeFileSync(file, "existing file");
  expect(() => other.save(preview.sha256, file)).toThrow();
  expect(readFileSync(file, "utf8")).toBe("existing file");
  other.save(preview.sha256, file + ".new");
  expect(store.status().state).toBe("exported");
  expect(() => store.save(preview.sha256, file + ".copy")).toThrow();
  store.choose(false);
  expect(readFileSync(file + ".new", "utf8")).toBe(preview.json);
  const db = new DatabaseSync(path);
  try {
    expect(db.prepare("SELECT * FROM samples").all()).toEqual([]);
    expect(db.prepare("SELECT * FROM consent").all()).toEqual([]);
  } finally { db.close(); }
});

it("revocation, a new week and a changed policy all invalidate the previous preview", () => {
  const { store, path, sample, advance, file } = fixture();
  store.choose(true);
  sample(10);
  advance();
  const first = store.status().preview!;
  sample(10);
  advance();
  expect(() => store.save(first.sha256, file)).toThrow();
  const second = store.status().preview!;
  store.choose(false);
  expect(() => store.save(second.sha256, file)).toThrow();
  store.choose(true);
  sample(10);
  advance();
  const third = store.status().preview!;
  const db = new DatabaseSync(path);
  try { db.exec("UPDATE consent SET policy='obsolete'"); } finally { db.close(); }
  expect(store.status()).toEqual({ enabled: false, state: "off" });
  expect(() => store.save(third.sha256, file)).toThrow();
  expect(existsSync(file)).toBe(false);
  expect(store.choose(true).sampleSize).toBe(0);
});

it("fails closed on clock rollback and does not revive older consent", () => {
  const { store, advance } = fixture();
  store.choose(true);
  advance(-week);
  expect(store.status().enabled).toBe(false);
  advance();
  expect(store.begin()).toBeUndefined();
});
