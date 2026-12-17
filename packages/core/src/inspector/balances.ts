import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite, isMissing, jsonText, object } from "../config/atomic.js";
import { limitedText, safeOrigin } from "../config/secure-sync.js";
import { keysOfUpstream } from "../router/key-pool.js";
import type { UpstreamProfile } from "../types.js";

export function balanceUrl(base: string, path: string) {
  const origin = safeOrigin(base).origin;
  if (!/^\/(?!\/)/.test(path) || /[?#\\\s\x00-\x1f]/.test(path) || path.length > 512)
    throw Error("Invalid query path");
  const url = new URL(path, origin);
  if (url.origin !== origin) throw Error("Invalid origin");
  return url.href;
}
function fieldAt(data: unknown, path: string) {
  for (const part of path.split(".")) {
    if (!part || !data || typeof data !== "object" || !Object.hasOwn(data, part)) return;
    data = (data as Record<string, unknown>)[part];
  }
  return data;
}
function resetTime(value: unknown) {
  let time = NaN;
  if (typeof value === "string" && /^\d{4}-\d\d-\d\d/.test(value)) time = Date.parse(value);
  else if (
    (typeof value === "number" || typeof value === "string") &&
    /^\d{10}(?:\d{3})?$/.test(String(value))
  )
    time = Number(value) * (String(value).length === 10 ? 1000 : 1);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}
export function parseBalance(payload: unknown, field: string, resetField: string) {
  const raw = fieldAt(payload, field);
  const remaining = typeof raw === "string" && /^-?\d+(?:\.\d+)?$/.test(raw.trim()) ? Number(raw) : raw;
  if (typeof remaining !== "number" || !Number.isFinite(remaining)) throw Error("Missing balance");
  const resetAt = resetField && resetTime(fieldAt(payload, resetField));
  return { remaining, ...(resetAt ? { resetAt } : {}) };
}
export interface BalanceRule {
  id: string;
  keyIndex: number;
  path: string;
  field: string;
  resetField: string;
  unit: string;
  threshold: number;
  auto: boolean;
  value?: number;
  resetAt?: string;
}
interface Stored {
  rule: BalanceRule;
  remaining?: number;
  checkedAt?: string;
  resetAt?: string;
  error?: boolean;
  attempt?: number;
}
const HOUR = 3600000;
export class Balances {
  private readonly path: string;
  private saved: Record<string, Stored> = {};
  private active = new Map<
    string,
    { key: string; ref: string; profile: UpstreamProfile; keyIndex: number }
  >();
  private pending = new Set<string>();
  private timer?: NodeJS.Timeout;
  private abort = new AbortController();
  constructor(
    dir: string,
    private readonly salt: string,
    private readonly now = Date.now,
    private readonly transport = fetch,
  ) {
    this.path = join(dir, "balances.json");
    try {
      this.saved = object(JSON.parse(readFileSync(this.path, "utf8"))) as Record<string, Stored>;
    } catch (e) {
      if (!isMissing(e)) this.saved = {};
    }
  }
  sync(profiles: UpstreamProfile[]) {
    this.active.clear();
    for (const profile of profiles)
      keysOfUpstream(profile).forEach((key, keyIndex) => {
        const ref = createHmac("sha256", this.salt)
          .update(JSON.stringify([profile.id, profile.protocol, profile.baseUrl, key]))
          .digest("hex");
        this.active.set(JSON.stringify([profile.id, keyIndex]), { profile, key, keyIndex, ref });
      });
    const keep = new Set([...this.active.values()].map((x) => x.ref));
    let changed = false;
    for (const id of Object.keys(this.saved))
      if (!keep.has(id)) {
        delete this.saved[id];
        changed = true;
      }
    if (changed)
      try {
        this.persist();
      } catch {
        /* Removed credentials are inaccessible through the live map. */
      }
  }
  private persist() {
    atomicWrite(this.path, jsonText(this.saved));
  }
  private get(id: string, keyIndex: number) {
    const entry = this.active.get(JSON.stringify([id, keyIndex]));
    if (!entry) throw Error("Unknown provider key");
    return entry;
  }
  private stale(row: Stored) {
    return (
      !row.checkedAt ||
      row.error ||
      !Number.isFinite(Date.parse(row.checkedAt)) ||
      (row.resetAt && Date.parse(row.resetAt) <= this.now()) ||
      this.now() - Date.parse(row.checkedAt) > (row.rule.path ? 2 : 24) * HOUR
    );
  }
  read(id: string, keyIndex: number) {
    const entry = this.active.get(JSON.stringify([id, keyIndex]));
    const row = entry && this.saved[entry.ref];
    if (!row?.rule || row.remaining === undefined || !row.checkedAt || this.stale(row)) return;
    return {
      remaining: row.remaining,
      checkedAt: row.checkedAt,
      unit: row.rule.unit,
      exhausted: row.remaining <= 0,
    };
  }
  list() {
    return [...this.active.values()].map(({ profile, keyIndex, ref }) => {
      const row = this.saved[ref],
        reading = this.read(profile.id, keyIndex);
      return {
        id: profile.id,
        name: profile.name,
        keyIndex,
        ...(row?.rule
          ? {
              rule: { ...row.rule, keyIndex },
              remaining: row.remaining,
              checkedAt: row.checkedAt,
              resetAt: row.resetAt,
              error: !!row.error,
              stale: !!this.stale(row),
              unit: row.rule.unit,
              low: !!reading && reading.remaining <= row.rule.threshold,
            }
          : {}),
      };
    });
  }
  configure(input: unknown) {
    const raw = object(input);
    const { id, keyIndex, path, field, resetField, unit, threshold, auto, value, resetAt } = raw;
    if (
      typeof id !== "string" ||
      typeof keyIndex !== "number" ||
      typeof path !== "string" ||
      typeof field !== "string" ||
      typeof resetField !== "string" ||
      typeof unit !== "string" ||
      unit.length > 30 ||
      typeof threshold !== "number" ||
      !Number.isFinite(threshold) ||
      threshold < 0 ||
      typeof auto !== "boolean" ||
      field.length > 200 ||
      resetField.length > 200
    )
      throw Error("Invalid balance rule");
    const { ref, profile } = this.get(id, keyIndex);
    const rule: BalanceRule = {
      id,
      keyIndex,
      path,
      field,
      resetField,
      unit,
      threshold,
      auto: auto && !!path,
    };
    let saved: Stored | undefined;
    if (path) {
      balanceUrl(profile.baseUrl, path);
      if (!field.trim()) throw Error("Missing balance field");
      saved = { rule };
    } else if (value !== undefined) {
      if (typeof value !== "number" || !Number.isFinite(value) || (resetAt && !resetTime(resetAt)))
        throw Error("Invalid manual balance");
      rule.value = value;
      rule.resetAt = resetTime(resetAt);
      saved = {
        rule,
        remaining: value,
        resetAt: rule.resetAt,
        checkedAt: new Date(this.now()).toISOString(),
      };
    }
    const before = this.saved[ref];
    if (saved) this.saved[ref] = saved;
    else delete this.saved[ref];
    try {
      this.persist();
    } catch (e) {
      if (before) this.saved[ref] = before;
      else delete this.saved[ref];
      throw e;
    }
  }
  async check(id: string, keyIndex: number) {
    const { ref, key, profile } = this.get(id, keyIndex);
    const row = this.saved[ref];
    if (!row?.rule.path || !profile.enabled || this.pending.has(ref))
      throw Error("Balance check unavailable");
    this.pending.add(ref);
    const { path, field, resetField } = row.rule;
    try {
      const headers = new Headers({ Accept: "application/json" });
      if (profile.protocol === "anthropic") headers.set("x-api-key", key);
      else if (profile.protocol === "google-native") headers.set("x-goog-api-key", key);
      else headers.set("Authorization", "Bearer " + key);
      const response = await this.transport(balanceUrl(profile.baseUrl, path), {
        headers,
        method: "GET",
        redirect: "error",
        signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(10000)]),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw Error("Query failed");
      }
      const parsed = parseBalance(JSON.parse(await limitedText(response, 256 * 1024)), field, resetField);
      row.remaining = parsed.remaining;
      row.resetAt = parsed.resetAt;
      row.checkedAt = new Date(this.now()).toISOString();
      row.error = false;
    } catch {
      row.error = true;
    } finally {
      this.pending.delete(ref);
      row.attempt = this.now();
    }
    if (this.saved[ref] === row) this.persist();
  }
  async refreshDue() {
    for (const { profile, keyIndex, ref } of this.active.values()) {
      const row = this.saved[ref];
      if (this.abort.signal.aborted) return;
      if (
        profile.enabled &&
        row?.rule?.auto &&
        row.rule.path &&
        (!row.attempt || this.now() - row.attempt >= HOUR)
      )
        await this.check(profile.id, keyIndex).catch(() => {});
    }
  }
  start() {
    if (this.timer) return;
    this.abort = new AbortController();
    void this.refreshDue();
    this.timer = setInterval(() => void this.refreshDue(), 60000);
    this.timer.unref();
  }
  stop() {
    this.abort.abort();
    clearInterval(this.timer);
    this.timer = undefined;
  }
}
