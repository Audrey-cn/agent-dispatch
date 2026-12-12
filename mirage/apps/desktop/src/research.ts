import { createHash, createHmac, randomBytes } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ResearchStatus } from "./research-types.js";
import question from "./research-question.json" with { type: "json" };
import dispatchQuestion from "./dispatch-research-question.json" with { type: "json" };
import deliveryQuestion from "./research-delivery-question.json" with { type: "json" };

export const WEEK = 604_800_000;
const schema = "feedback-lab.contribution/v1";
const sha256 = (s: string) => createHash("sha256").update(s, "ascii").digest("hex");
// Match Feedback Lab's ensure_ascii=True, sorted, compact encoding. No trailing LF.
const encode = (value: unknown) => JSON.stringify(value).replace(/[\x7f-\uffff]/g,
  char => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));
function declare({ app, metric, revision, notice }: typeof question) {
  const policy = sha256(encode([schema, app, metric, revision, notice]));
  return { app, metric, revision, policy };
}

const gateway = declare(question);
const dispatch = declare(dispatchQuestion);
const delivery = declare(deliveryQuestion);
export const deliveryPolicy = delivery.policy;

/** Manual-only study in its own database. No pairing or host-supplied policy. */
export function dispatchStudy(file: string, clock?: () => number): ResearchStore {
  return new ResearchStore(file, clock, undefined, "dispatch");
}

type Grant = { epoch: string; first: number; latest: number; taken: number; policy: string };
type Band = { size: "20-49" | "50"; rate: string };

function band(n: number, hits: number): Band | undefined {
  if (n < 20) return;
  const lower = 20 * Math.floor(5 * hits / n);
  const rate = Math.min(hits, n - hits) < 5 ? "suppressed" : lower + "-" + (lower + 19) + "%";
  return { size: n === 50 ? "50" : "20-49", rate };
}

function preview(study: typeof gateway, epoch: string, period: number, { size, rate }: Band) {
  const { app, metric, revision, policy } = study;
  // Independent opaque ID per closed week, stable on repeated preview or restart.
  const report_id = createHmac("sha256", Buffer.from(epoch, "hex")).update(String(period)).digest("hex").slice(0, 32);
  const json = encode({ app, metric, period, policy_sha256: policy, rate, report_id, revision, schema, size });
  return { json, sha256: sha256(json) };
}

/** Private to the desktop profile. No IPC accepts observations, paths or policy text. */
export class ResearchStore {
  private db?: DatabaseSync;

  private readonly study: typeof gateway;
  private readonly pairing?: string;

  constructor(private readonly file: string, private readonly clock = Date.now,
              pairing?: string, scope: "gateway" | "dispatch" = "gateway") {
    this.study = scope === "dispatch" ? dispatch : gateway;
    this.pairing = scope === "gateway" ? pairing : undefined;
  }

  private open(): DatabaseSync {
    if (this.db) return this.db;
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    if (!existsSync(this.file)) closeSync(openSync(this.file, "wx", 0o600));
    const meta = lstatSync(this.file);
    if (!meta.isFile() || meta.nlink !== 1 || (process.platform !== "win32" && (meta.mode & 0o077))) {
      throw Error("Unsafe research store");
    }
    const db = new DatabaseSync(this.file);
    try {
      db.exec("PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; BEGIN IMMEDIATE");
      // Gateway stores predate this distinction and retain application_id=0.
      // Reject swapped paths before a policy mismatch could erase another grant.
      const expected = this.study === dispatch ? 0x4d445350 : 0; // MDSP
      const id = db.prepare("PRAGMA application_id").get()?.application_id;
      if (id !== expected) {
        if (id !== 0 || db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
          throw Error("Wrong research database");
        }
        db.exec(`PRAGMA application_id=${expected}`);
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS consent (
          id INTEGER PRIMARY KEY CHECK (id=1), policy TEXT NOT NULL, epoch TEXT NOT NULL,
          first INTEGER NOT NULL, latest INTEGER NOT NULL, taken INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS delivery (
          id INTEGER PRIMARY KEY CHECK(id=1), binding TEXT NOT NULL, epoch TEXT NOT NULL,
          first INTEGER NOT NULL, sent INTEGER, pending INTEGER
        ) STRICT;
        CREATE TABLE IF NOT EXISTS samples (
          period INTEGER NOT NULL, rank TEXT NOT NULL, hit INTEGER NOT NULL CHECK(hit IN (0,1)),
          PRIMARY KEY(period,rank)
        ) STRICT, WITHOUT ROWID;
        COMMIT;
      `);
      this.db = db;
      return db;
    } catch (err) {
      db.close();
      throw err;
    }
  }

  private transaction<T>(fn: (db: DatabaseSync, now: number, period: number) => T): T {
    const db = this.open();
    const now = this.clock();
    if (!Number.isSafeInteger(now) || now < WEEK) throw Error("Invalid research clock");
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn(db, now, Math.floor(now / WEEK));
      db.exec("COMMIT");
      return result;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  private clear(db: DatabaseSync) {
    db.exec("DELETE FROM delivery; DELETE FROM samples; DELETE FROM consent");
  }

  private grant(db: DatabaseSync, period: number) {
    const row = db.prepare("SELECT * FROM consent WHERE id=1").get() as Grant | undefined;
    if (!row) return;
    // A change of purpose cannot be undone by downgrading. Nor can a clock
    // rollback re-open a sealed week for editing or a second handoff.
    if (row.policy !== this.study.policy || !/^[a-f0-9]{64}$/.test(row.epoch) ||
        row.first < 1 || row.latest > period || row.first > row.latest + 1 || row.taken >= period) {
      this.clear(db);
      return;
    }
    const delivery = db.prepare("SELECT binding, epoch FROM delivery").get();
    if (delivery && (delivery.binding !== this.binding() || delivery.epoch !== row.epoch)) {
      this.revokeDelivery(db);
    }
    if (period > row.latest) {
      db.prepare("UPDATE delivery SET pending=NULL WHERE pending < ?").run(period - 1);
      db.prepare("DELETE FROM samples WHERE period < ?").run(period - 1);
      db.prepare("UPDATE consent SET latest=?").run(period);
    }
    return row;
  }

  private samples(db: DatabaseSync, period: number) {
    const { n, hits } = db.prepare("SELECT count(*) n, total(hit) hits FROM samples WHERE period=?")
      .get(period) as { n: number; hits: number };
    if (n > 50 || hits < 0 || hits > n || !Number.isInteger(hits)) throw Error("Invalid sample");
    return { n, band: band(n, hits) };
  }

  private read(db: DatabaseSync, period: number): ResearchStatus {
    const grant = this.grant(db, period);
    if (!grant) return { enabled: false, state: "off" };
    const current = this.samples(db, period);
    const status: ResearchStatus = {
      enabled: true, state: "collecting", sampleSize: current.n, localRate: current.band?.rate,
      nextAt: (Math.max(grant.first, period) + 1) * WEEK,
    };
    const previous = period - 1;
    if (previous < grant.first) return status;
    if (previous === grant.taken) return { ...status, state: "exported" };
    const group = this.samples(db, previous).band;
    if (!group) return { ...status, state: "insufficient" };
    // Reserve a qualified week for one handoff method only.
    if (db.prepare("SELECT 1 FROM delivery WHERE first<=?").get(previous)) return { ...status, state: "ready" };
    return { ...status, state: "ready", preview: preview(this.study, grant.epoch, previous, group) };
  }

  private binding() {
    return this.pairing && sha256(encode([deliveryPolicy, this.pairing]));
  }

  private revokeDelivery(db: DatabaseSync) {
    // An unacknowledged report may already be in the inbox. Never reissue it
    // manually after stopping retries. No data from that period is re-enrolled.
    const pending = db.prepare("SELECT pending FROM delivery").get()?.pending;
    if (typeof pending === "number") db.prepare("DELETE FROM samples WHERE period=?").run(pending);
    db.exec("DELETE FROM delivery");
  }

  chooseDelivery(enabled: boolean) {
    const binding = this.binding();
    if (!binding || typeof enabled !== "boolean") throw Error("Pairing required");
    this.transaction((db, now, period) => {
      if (!enabled) return this.revokeDelivery(db);
      const grant = this.grant(db, period);
      if (!grant) return;
      db.prepare("INSERT OR IGNORE INTO delivery(id,binding,epoch,first) VALUES(1,?,?,?)")
        .run(binding, grant.epoch, Math.max(grant.first, Math.ceil(now / WEEK)));
    });
    if (enabled && !this.deliveryGrant()) throw Error("Study consent required");
  }

  deliveryGrant(): { nextAt: number; sentAt?: number } | undefined {
    if (!this.pairing || (!this.db && !existsSync(this.file))) return;
    return this.transaction((db, _, period) => {
      if (!this.grant(db, period)) return;
      const link = db.prepare("SELECT first,sent FROM delivery").get();
      if (!link || typeof link.first !== "number" || link.first < 1) return;
      return { nextAt: (Math.max(period, link.first) + 1) * WEEK,
        sentAt: typeof link.sent === "number" ? link.sent : undefined };
    });
  }

  // The only payload allowed onto the paired channel. Retry yields identical
  // bytes even after a process restart or a lost receipt.
  handoff(ack?: string) {
    if (!this.pairing || (!this.db && !existsSync(this.file))) return;
    return this.transaction((db, now, period) => {
      const grant = this.grant(db, period);
      const previous = period - 1;
      if (!grant || grant.first > previous || grant.taken === previous) return;
      const link = db.prepare("SELECT pending FROM delivery WHERE first>=? AND first<=?").get(grant.first, previous);
      if (!link) return;
      const group = this.samples(db, previous).band;
      if (!group) return;
      const report = preview(delivery, grant.epoch, previous, group);
      if (ack === undefined) {
        db.prepare("UPDATE delivery SET pending=?").run(previous);
      } else {
        if (link.pending !== previous || ack !== report.sha256) return;
        db.prepare("UPDATE consent SET taken=?").run(previous);
        db.prepare("DELETE FROM samples WHERE period=?").run(previous);
        db.prepare("UPDATE delivery SET sent=?,pending=NULL").run(now);
      }
      return report;
    });
  }

  status(): ResearchStatus {
    if (!this.db && !existsSync(this.file)) return { enabled: false, state: "off" };
    try {
      return this.transaction((db, _, period) => this.read(db, period));
    } catch {
      return { enabled: false, state: "unavailable" };
    }
  }

  choose(enabled: boolean): ResearchStatus {
    if (typeof enabled !== "boolean") throw Error("Explicit research choice required");
    if (!enabled && !this.db && !existsSync(this.file)) return { enabled: false, state: "off" };
    return this.transaction((db, now, period) => {
      if (!enabled) this.clear(db);
      else if (!this.grant(db, period)) {
        this.clear(db);
        db.prepare("INSERT INTO consent VALUES (1,?,?,?,?, -1)")
          .run(this.study.policy, randomBytes(32).toString("hex"), Math.ceil(now / WEEK), period);
      }
      return this.read(db, period);
    });
  }

  begin(): ((hit: boolean) => void) | undefined {
    if (!this.db && !existsSync(this.file)) return;
    const start = this.transaction((db, _, period) => {
      const grant = this.grant(db, period);
      return grant && { epoch: grant.epoch, period };
    });
    if (!start) return;
    let done = false;
    return hit => {
      if (done || typeof hit !== "boolean") return;
      done = true;
      this.transaction((db, _, period) => {
        if (this.grant(db, period)?.epoch !== start.epoch || start.period !== period) return;
        // Random ranks keep a uniform bounded sample without request or task IDs.
        const rank = randomBytes(16).toString("hex");
        db.prepare("INSERT INTO samples VALUES (?,?,?)").run(period, rank, Number(hit));
        db.prepare(`DELETE FROM samples WHERE period=? AND rank IN
          (SELECT rank FROM samples WHERE period=? ORDER BY rank LIMIT -1 OFFSET 50)`).run(period, period);
      });
    };
  }

  save(expected: string, file: string): void {
    if (!/^[a-f0-9]{64}$/.test(expected) || this.status().preview?.sha256 !== expected) {
      throw Error("Stale research preview");
    }
    // Reserve the destination before consuming. Never overwrite or follow a symlink.
    const fd = openSync(file, "wx", 0o600);
    try {
      const report = this.transaction((db, _, period) => {
        const current = this.read(db, period).preview;
        if (!current || current.sha256 !== expected) return;
        db.prepare("UPDATE consent SET taken=?").run(period - 1);
        db.prepare("DELETE FROM samples WHERE period=?").run(period - 1);
        return current.json;
      });
      if (!report) throw Error("Stale research preview");
      // A write failure after handoff must not allow a second export.
      writeFileSync(fd, report, "ascii");
    } finally {
      closeSync(fd);
    }
  }

  close() {
    this.db?.close();
    this.db = undefined;
  }
}
