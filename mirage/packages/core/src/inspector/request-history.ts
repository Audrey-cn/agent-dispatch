import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite } from "../config/atomic.js";
import type { InspectorRecord } from "../types.js";

export interface HistoryItem {
  id: string;
  timestamp: string;
  slotId: string;
  upstreamId: string;
  targetModel: string;
  statusCode: number;
  totalMs: number;
  tokens?: number;
  failovers: number;
}

function label(s: string) {
  return s.replace(/[?#].*|(?:bearer\s+|sk-)[^\s]+|https?:\/\/\S+/gi, "***").slice(0, 128);
}

// Use the same allowlist when reading old records. Never persist bodies, error text or headers.
function entry(r: HistoryItem): HistoryItem | undefined {
  if (
    !r ||
    !r.id ||
    ![r.id, r.timestamp, r.slotId, r.upstreamId, r.targetModel].every((x) => typeof x === "string") ||
    ![r.statusCode, r.totalMs, r.failovers, Date.parse(r.timestamp)].every(Number.isFinite)
  )
    return;
  return {
    id: label(r.id),
    timestamp: new Date(r.timestamp).toISOString(),
    slotId: label(r.slotId),
    upstreamId: label(r.upstreamId),
    targetModel: label(r.targetModel),
    statusCode: r.statusCode,
    totalMs: r.totalMs,
    tokens: Number.isFinite(r.tokens) ? r.tokens : undefined,
    failovers: r.failovers,
  };
}
const allowed = [0, 1, 7, 30];

export class RequestHistory {
  private readonly path: string;
  private days = 0;
  private entries: HistoryItem[] = [];
  constructor(
    dataDir: string,
    private readonly now = Date.now,
  ) {
    this.path = join(dataDir, "request-history.json");
    try {
      const data = JSON.parse(readFileSync(this.path, "utf8"));
      if (data.version !== 1 || !allowed.includes(data.days) || !data.days || !Array.isArray(data.entries))
        return;
      const rows = (data.entries as HistoryItem[]).map(entry).filter((e): e is HistoryItem => !!e);
      this.days = data.days;
      this.entries = rows.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
      this.persist(this.prune());
    } catch {
      /* A damaged optional log must not interrupt routing. */
    }
  }
  private prune(days = this.days) {
    const cutoff = new Date(this.now() - days * 86400000).toISOString();
    return this.entries.filter((x) => x.timestamp >= cutoff).slice(0, 2000);
  }
  private persist(entries: HistoryItem[], days = this.days) {
    if (days) atomicWrite(this.path, JSON.stringify({ version: 1, days, entries }));
    else rmSync(this.path, { force: true });
    this.days = days;
    this.entries = entries;
  }
  configure(days: number) {
    if (!allowed.includes(days)) throw Error("Invalid history retention");
    this.persist(days ? this.prune(days) : [], days);
  }
  record(r: InspectorRecord) {
    if (!this.days) return;
    const item = entry({
      ...r,
      tokens: r.usage?.totalTokenCount,
      failovers: r.failoverAttempts?.length ?? 0,
    });
    if (!item) return;
    this.entries = this.entries.filter((e) => e.id !== item.id);
    const index = this.entries.findIndex((x) => x.timestamp <= item.timestamp);
    this.entries.splice(index < 0 ? this.entries.length : index, 0, item);
    try {
      this.persist(this.prune());
    } catch {
      this.entries = this.prune();
    }
  }
  clear() {
    this.persist([]);
  }
  list() {
    const items = this.prune();
    if (items.length !== this.entries.length) this.persist(items);
    return { days: this.days, entries: structuredClone(items) };
  }
}
