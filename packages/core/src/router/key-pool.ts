import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite, isMissing, jsonText, object } from "../config/atomic.js";
import type { UpstreamProfile } from "../types.js";

export type KeyHardStatus = "invalid" | "exhausted";

export interface StickyKeyAlert {
  upstreamId: string;
  keyIndex: number;
  keyMasked: string;
  status: KeyHardStatus;
  statusCode: number;
  markedAt: string;
}

interface AlertsFile {
  version: 1;
  alerts: StickyKeyAlert[];
}

function maskApiKey(key: string): string {
  if (!key) return "";
  if (key.length <= 8) return "••••••••";
  return `${key.slice(0, 4)}••••${key.slice(-4)}`;
}

export function keysOfUpstream(upstream: Pick<UpstreamProfile, "apiKey" | "apiKeys">): string[] {
  const seen = new Set<string>();
  const list: string[] = [];
  for (const raw of [upstream.apiKey, ...(upstream.apiKeys ?? [])]) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    list.push(trimmed);
  }
  return list;
}

/**
 * Per-upstream API key pool with two distinct health tiers:
 * 1. Ephemeral cooldown (memory-only, e.g. HTTP 429 rate limit) — auto-recovers silently.
 * 2. Sticky hard alert (persisted redacted to key-alerts.json, e.g. HTTP 401/402/403) —
 *    surfaced in UI so the user knows which key is invalid or exhausted until replaced.
 */
export class UpstreamKeyPool {
  private readonly filePath?: string;
  private readonly now: () => number;
  private readonly cursors = new Map<string, number>();
  private readonly cooldowns = new Map<string, { upstreamId: string; until: number; credential: string }>();
  private readonly sticky = new Map<string, StickyKeyAlert>();

  constructor(options: { dataDir?: string; now?: () => number } = {}) {
    this.filePath = options.dataDir ? join(options.dataDir, "key-alerts.json") : undefined;
    this.now = options.now ?? Date.now;
    this.load();
  }

  private slotKey(upstreamId: string, keyIndex: number): string {
    return `${upstreamId}::${keyIndex}`;
  }

  private load(): void {
    if (!this.filePath) return;
    try {
      const parsed = object(JSON.parse(readFileSync(this.filePath, "utf8")));
      if (parsed.version === 1 && Array.isArray(parsed.alerts)) {
        for (const item of parsed.alerts) {
          const alert = object(item);
          if (
            typeof alert.upstreamId === "string" &&
            typeof alert.keyIndex === "number" &&
            typeof alert.keyMasked === "string" &&
            (alert.status === "invalid" || alert.status === "exhausted") &&
            typeof alert.statusCode === "number" &&
            typeof alert.markedAt === "string"
          ) {
            this.sticky.set(this.slotKey(alert.upstreamId, alert.keyIndex), alert as unknown as StickyKeyAlert);
          }
        }
      }
    } catch (err) {
      if (!isMissing(err)) {
        // Corrupt alert cache must never block gateway startup.
      }
    }
  }

  private save(): void {
    if (!this.filePath) return;
    const payload: AlertsFile = { version: 1, alerts: [...this.sticky.values()] };
    try {
      atomicWrite(this.filePath, jsonText(payload));
    } catch {
      // Non-fatal persistence error.
    }
  }

  pickOrder(upstream: UpstreamProfile): Array<{ index: number; key: string; masked: string }> {
    const keys = keysOfUpstream(upstream);
    if (keys.length <= 1) {
      const key = keys[0] ?? upstream.apiKey ?? "";
      return [{ index: 0, key, masked: maskApiKey(key) }];
    }
    const start = (this.cursors.get(upstream.id) ?? 0) % keys.length;
    this.cursors.set(upstream.id, (start + 1) % keys.length);

    const healthy: Array<{ index: number; key: string; masked: string }> = [];
    const dead: Array<{ index: number; key: string; masked: string }> = [];

    for (let offset = 0; offset < keys.length; offset++) {
      const index = (start + offset) % keys.length;
      const key = keys[index]!;
      const item = { index, key, masked: maskApiKey(key) };
      const id = this.slotKey(upstream.id, index);
      if (this.sticky.has(id)) {
        dead.push(item);
        continue;
      }
      healthy.push(item);
    }
    // All keys marked dead -> still probe 1 so the caller gets the live upstream error.
    return healthy.length ? healthy : [dead[0]!];
  }

  // Keep quota state separate from authentication errors. Slots and effort variants
  // using the same credential and model share a window, unrelated models do not.
  private quotaKey(upstream: UpstreamProfile, model: string, key: string) {
    return createHash("sha256").update(JSON.stringify([upstream.id, upstream.baseUrl, model, key])).digest("hex");
  }

  remainingMs(upstream: UpstreamProfile, model: string, key: string): number {
    const id = this.quotaKey(upstream, model, key);
    const entry = this.cooldowns.get(id);
    if (!entry) return 0;
    const left = entry.until - this.now();
    if (left <= 0) this.cooldowns.delete(id);
    return Math.max(0, left);
  }

  recordRateLimit(upstream: UpstreamProfile, model: string, key: string, ms: number): void {
    if (ms <= 0) return;
    const now = this.now();
    for (const [id, entry] of this.cooldowns) if (entry.until <= now) this.cooldowns.delete(id);
    const id = this.quotaKey(upstream, model, key);
    const until = Math.max(now + ms, this.cooldowns.get(id)?.until ?? 0);
    this.cooldowns.set(id, { upstreamId: upstream.id, until, credential: createHash('sha256').update(key).digest('hex') });
  }

  recordHardFailure(upstreamId: string, keyIndex: number, key: string, statusCode: number): void {
    const status: KeyHardStatus = statusCode === 402 ? "exhausted" : "invalid";
    this.sticky.set(this.slotKey(upstreamId, keyIndex), {
      upstreamId,
      keyIndex,
      keyMasked: maskApiKey(key),
      status,
      statusCode,
      markedAt: new Date(this.now()).toISOString(),
    });
    this.save();
  }

  recordSuccess(upstreamId: string, keyIndex: number): void {
    const id = this.slotKey(upstreamId, keyIndex);
    if (this.sticky.delete(id)) {
      this.save();
    }
  }

  // Carry state by credential, never by its position in the editor.
  reconcile(previous: UpstreamProfile[], next: UpstreamProfile[]): void {
    let changed = false;
    for (const before of previous) {
      const after = next.find(u => u.id === before.id);
      if (!after || before.baseUrl !== after.baseUrl || before.protocol !== after.protocol) {
        this.clearUpstream(before.id);
        this.cursors.delete(before.id);
        continue;
      }
      const oldKeys = keysOfUpstream(before);
      const keys = keysOfUpstream(after);
      if (keys.length === oldKeys.length && keys.every((k,i)=>k===oldKeys[i])) continue;
      const remaining = new Set(keys.map(k=>createHash("sha256").update(k).digest("hex")));
      for (const [id,entry] of this.cooldowns) {
        if (entry.upstreamId === before.id && !remaining.has(entry.credential)) this.cooldowns.delete(id);
      }
      const alerts = [...this.sticky.values()].filter(a=>a.upstreamId===before.id);
      for (const a of alerts) this.sticky.delete(this.slotKey(before.id,a.keyIndex));
      for (const a of alerts) {
        const oldKey = oldKeys[a.keyIndex];
        const index = oldKey ? keys.indexOf(oldKey) : -1;
        if (index >= 0) this.sticky.set(this.slotKey(before.id,index),{...a,keyIndex:index});
      }
      changed ||= alerts.length>0;
    }
    if (changed) this.save();
  }

  clearUpstream(upstreamId?: string): void {
    let changed = false;
    if (!upstreamId) {
      this.cooldowns.clear();
      if (this.sticky.size > 0) {
        this.sticky.clear();
        changed = true;
      }
    } else {
      const prefix = `${upstreamId}::`;
      for (const [k, entry] of this.cooldowns) {
        if (entry.upstreamId === upstreamId) this.cooldowns.delete(k);
      }
      for (const k of [...this.sticky.keys()]) {
        if (k.startsWith(prefix)) {
          this.sticky.delete(k);
          changed = true;
        }
      }
    }
    if (changed) this.save();
  }

  getStickyAlerts(): StickyKeyAlert[] {
    return [...this.sticky.values()].sort(
      (a, b) => a.upstreamId.localeCompare(b.upstreamId) || a.keyIndex - b.keyIndex,
    );
  }
}
