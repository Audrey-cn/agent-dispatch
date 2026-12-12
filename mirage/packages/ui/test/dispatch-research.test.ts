import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { dispatchStudy, ResearchStore, WEEK, deliveryPolicy } from "../../../apps/desktop/src/research";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const run of cleanup.splice(0).reverse()) run(); });

function fixture(offset = 0) {
  let now = 2900 * WEEK + offset;
  const clock = () => now;
  const dir = mkdtempSync(join(tmpdir(), "dispatch-research-"));
  cleanup.push(() => rmSync(dir, { force: true, recursive: true }));
  const db = join(dir, "reviews.sqlite3");
  const gatewayDb = join(dir, "gateway.sqlite3");
  const file = join(dir, "report.json");
  function track(store: ResearchStore) {
    cleanup.push(() => store.close());
    return store;
  }
  const open = (path = db) => track(dispatchStudy(path, clock));
  const gateway = (path = gatewayDb) => track(new ResearchStore(path, clock, "fixture-pair"));
  return { store: open(), db, gatewayDb, file, open, gateway, advance: (ms = WEEK) => now += ms };
}

function sample(store: ResearchStore, accepted: number, total = 20) {
  for (let i = 0; i < total; ++i) store.begin()!(i < accepted);
}

it("requires explicit opt-in and never offers the gateway delivery channel", () => {
  const { store, db, advance } = fixture();
  expect(store.status()).toEqual({ state: "off", enabled: false });
  expect(store.begin()).toBeUndefined();
  expect(() => store.choose(1 as unknown as boolean)).toThrow();
  store.choose(false);
  expect(() => store.chooseDelivery(true)).toThrow("Pairing required");
  expect(existsSync(db)).toBe(false);
  store.choose(true);
  sample(store, 13);
  advance();
  const preview = store.status().preview!;
  expect(preview).toBeDefined();
  expect(() => store.chooseDelivery(true)).toThrow("Pairing required");
  expect(store.deliveryGrant()).toBeUndefined();
  expect(store.handoff()).toBeUndefined();
  expect(store.handoff(preview.sha256)).toBeUndefined();
  expect(store.status().preview).toEqual(preview);
});

it("binds each new human decision to one grant, including when another connection reopens it", () => {
  const { store, open, advance, file } = fixture();
  store.choose(true);
  sample(store, 10);
  advance();
  const old = store.status().preview!;
  const pending = store.begin()!;
  const other = open();
  other.choose(false);
  expect(store.begin()).toBeUndefined();
  expect(() => store.save(old.sha256, file)).toThrow();
  expect(other.choose(true)).toMatchObject({ state: "collecting", sampleSize: 0 });
  pending(true);
  expect(store.status().sampleSize).toBe(0);
  const current = store.begin()!;
  current("yes" as unknown as boolean);
  expect(other.status().sampleSize).toBe(0);
  current(false);
  current(true);
  expect(other.status().sampleSize).toBe(1);
  expect(existsSync(file)).toBe(false);
});

it("excludes partial enrollment weeks, late decisions and samples below 20", () => {
  const { store, advance } = fixture(1);
  expect(store.choose(true).nextAt).toBe(2902 * WEEK);
  sample(store, 10);
  advance(WEEK - 1);
  expect(store.status()).toMatchObject({ state: "collecting", sampleSize: 0 });
  sample(store, 10, 19);
  expect(store.status().localRate).toBeUndefined();
  const late = store.begin()!;
  advance();
  late(false);
  expect(store.status()).toMatchObject({ state: "insufficient", sampleSize: 0 });
  expect(store.status().preview).toBeUndefined();
});

it("exports canonical Feedback Lab bytes only after manual confirmation, once per week", () => {
  const { store, open, advance, file } = fixture();
  store.choose(true);
  sample(store, 12);
  advance();
  const preview = store.status().preview!;
  const report = JSON.parse(preview.json);
  expect(report).toEqual({
    app: "mirage-dispatch", metric: "review-accepted", period: 2900,
    // Independently computed with feedback_lab.contribution.Question.policy.
    policy_sha256: "e85cd38325da747fd31affe8995307d0579d48c0b56af9bd2fd62c81551cc239",
    rate: "60-79%", report_id: expect.stringMatching(/^[0-9a-f]{32}$/),
    revision: 1, schema: "feedback-lab.contribution/v1", size: "20-49",
  });
  expect(preview.json).toBe(JSON.stringify(report, Object.keys(report).sort()));
  expect(createHash("sha256").update(preview.json).digest("hex")).toBe(preview.sha256);
  expect(existsSync(file)).toBe(false);
  store.close();
  const reopened = open();
  expect(reopened.status().preview).toEqual(preview);
  expect(() => reopened.save("f".repeat(64), file)).toThrow();
  reopened.save(preview.sha256, file);
  expect(readFileSync(file, "ascii")).toBe(preview.json);
  expect(reopened.status().state).toBe("exported");
  expect(() => reopened.save(preview.sha256, file + ".again")).toThrow();
  reopened.choose(false);
  expect(readFileSync(file, "ascii")).toBe(preview.json);
});

it("bounds random boolean samples, suppresses small groups and expires unsaved weeks", () => {
  const { store, db, advance, file } = fixture();
  store.choose(true);
  sample(store, 80, 80);
  expect(store.status()).toMatchObject({ sampleSize: 50, localRate: "suppressed" });
  advance();
  const first = store.status().preview!;
  expect(JSON.parse(first.json)).toMatchObject({ size: "50", rate: "suppressed" });
  sample(store, 4);
  advance();
  expect(() => store.save(first.sha256, file)).toThrow();
  expect(JSON.parse(store.status().preview!.json)).toMatchObject({ size: "20-49", rate: "suppressed" });
  const inspect = new DatabaseSync(db, { readOnly: true });
  try {
    const samples = inspect.prepare("SELECT * FROM samples").all();
    expect(samples).toHaveLength(20);
    for (const row of samples) expect(row).toEqual({
      period: 2901, rank: expect.stringMatching(/^[0-9a-f]{32}$/), hit: expect.any(Number),
    });
    store.choose(false);
    for (const table of ["consent", "samples", "delivery"])
      expect(inspect.prepare(`SELECT * FROM ${table}`).all()).toEqual([]);
  } finally { inspect.close(); }
});

it("keeps the paired gateway grant and dispatch grant isolated even if paths are swapped", () => {
  const { store, db, gateway, gatewayDb, open, advance, file } = fixture();
  const stream = gateway();
  stream.choose(true);
  stream.chooseDelivery(true);
  sample(stream, 10);
  expect(store.status().enabled).toBe(false);
  store.choose(true);
  sample(store, 6);
  advance();
  const manual = store.status().preview!;
  const paired = stream.handoff()!;
  expect(JSON.parse(paired.json)).toMatchObject({
    app: "mirage", metric: "stream-first-pass", revision: 2, policy_sha256: deliveryPolicy,
  });
  expect(() => store.save(paired.sha256, file)).toThrow();
  expect(stream.handoff(manual.sha256)).toBeUndefined();
  for (const wrong of [open(gatewayDb), gateway(db)]) {
    expect(wrong.status().enabled).toBe(false);
    expect(() => wrong.choose(true)).toThrow();
    expect(() => wrong.choose(false)).toThrow();
  }
  expect(store.status().preview).toEqual(manual);
  expect(stream.handoff()).toEqual(paired);
  stream.choose(false);
  expect(store.status().preview).toEqual(manual);
});

it("rejects copied gateway consent and closes enrollment after clock rollback", () => {
  const { store, db, gateway, gatewayDb, advance } = fixture();
  const stream = gateway();
  stream.choose(true);
  store.choose(true);
  sample(store, 8);
  const source = new DatabaseSync(gatewayDb, { readOnly: true });
  const target = new DatabaseSync(db);
  try {
    const policy = source.prepare("SELECT policy FROM consent").get()!.policy as string;
    target.prepare("UPDATE consent SET policy=?").run(policy);
  } finally { source.close(); target.close(); }
  expect(store.begin()).toBeUndefined();
  expect(store.choose(true).sampleSize).toBe(0);
  advance(-WEEK);
  expect(store.status().enabled).toBe(false);
  advance();
  expect(store.begin()).toBeUndefined();
  expect(stream.status().enabled).toBe(true);
});
