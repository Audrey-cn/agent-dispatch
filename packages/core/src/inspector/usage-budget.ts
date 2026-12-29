import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { estimateGenAITokens, UpstreamError } from "../adapters/index.js";
import { atomicWrite, isMissing, object } from "../config/atomic.js";
import { keysOfUpstream } from "../router/key-pool.js";
import { getAuxiliaryRoles } from "../router/group-context.js";
import { estimateReferenceUsd } from "./builtin-pricing.js";
import { parseModelEffort } from "../sanitizer/effort.js";
import type { GenAIUsageMetadata, RoutesConfig, UpstreamProfile } from "../types.js";
import type { StatsPeriod } from "./usage-stats.js";
import type {
  BudgetPolicy, ChargeIdentity, ChargeRow, ModelPrice, ProviderBalance, SkipReason,
  UsageBudgetReport, UsageCall, UsageMeter,
} from "./usage-budget-types.js";

const messages: Record<SkipReason, string> = {
  pool: "Backup pool not allowed. Review the slot's allowed providers.",
  exhausted: "Provider balance exhausted. Refresh the balance after replenishing it.",
  limit: "Daily cost limit reached or insufficient for this request. Review the limit or wait until local midnight.",
  unpriced: "Missing model price. Configure input and output rates for this provider.",
  "unknown-usage": "Today's cost is incomplete. Review the budget policy or wait until local midnight.",
  storage: "Local billing data unavailable. Check the Dispatch data directory.",
};

export class BudgetDeclined extends UpstreamError {
  constructor(readonly reason: SkipReason) {
    super(402, messages[reason]);
  }
}

function dayKey(daysAgo = 0): string {
  const now = new Date();
  now.setDate(now.getDate() - daysAgo);
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(n => String(n).padStart(2, "0")).join("-");
}

function id(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 1024) throw new Error("Invalid pricing target");
  return value;
}

function amount(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1e9) {
    throw new Error("Invalid budget or price");
  }
  return value;
}

function policyFrom(raw: unknown): BudgetPolicy {
  const value = object(raw);
  if (!Array.isArray(value.slots) || !Array.isArray(value.prices)) throw new Error("Invalid usage policy");
  const seenSlots = new Set<string>();
  const seenPrices = new Set<string>();
  return {
    prices: value.prices.map(entry => {
      const p = object(entry);
      const key = JSON.stringify([p.upstreamId, p.model]);
      if (seenPrices.has(key)) throw new Error("Duplicate model price");
      seenPrices.add(key);
      return {
        upstreamId: id(p.upstreamId), model: id(p.model), input: amount(p.input), output: amount(p.output),
        ...(p.cached === undefined ? {} : { cached: amount(p.cached) }),
      };
    }),
    slots: value.slots.map(entry => {
      const s = object(entry);
      const slotId = id(s.slotId);
      if (seenSlots.has(slotId) || (s.onLimit !== "stop" && s.onLimit !== "no-backups") ||
          (s.allowedBackups !== undefined && !Array.isArray(s.allowedBackups))) throw new Error("Invalid slot budget");
      seenSlots.add(slotId);
      return {
        slotId, onLimit: s.onLimit === "stop" ? "stop" : "no-backups",
        ...(s.dailyLimit === undefined ? {} : { dailyLimit: amount(s.dailyLimit) }),
        ...(s.allowedBackups === undefined ? {} : { allowedBackups: [...new Set(s.allowedBackups.map(id))] }),
      };
    }),
  };
}

function priced(price: ModelPrice, input: number, output: number, cached = 0, cacheCreate = 0): number {
  const clampedCached = Math.min(Math.max(0, cached), input);
  const clampedCreate = Math.min(Math.max(0, cacheCreate), input - clampedCached);
  return ((input - clampedCached - clampedCreate) * price.input + clampedCached * (price.cached ?? price.input) + clampedCreate * price.input * 1.25 + output * price.output) / 1e6;
}

function addUsage(row: ChargeRow, call: UsageCall) {
  if (call.skipped) {
    row.skipped++;
    return;
  }
  row.calls++;
  if ((call.statusCode ?? 0) >= 400) row.failures++;
  if (call.usage) {
    row.measured++;
    row.input += call.usage.promptTokenCount;
    row.output += call.usage.candidatesTokenCount;
    row.cached += call.usage.cachedContentTokenCount ?? 0;
  }
  if (call.referenceUsd !== undefined) row.referenceUsd = (row.referenceUsd ?? 0) + call.referenceUsd;
  if (call.estimatedUsd !== undefined) {
    row.priced++;
    row.estimatedUsd = (row.estimatedUsd ?? 0) + call.estimatedUsd;
  } else if (call.statusCode === 200) {
    row.unpricedSuccesses++;
  } else if (call.usage || [408, 499, 500, 502, 504].includes(call.statusCode ?? 0)) {
    // Failed delivery or a partial response is not proof of zero cost.
    row.unpricedFailures = (row.unpricedFailures ?? 0) + 1;
  }
}

function rowKey(identity: ChargeIdentity) {
  return JSON.stringify([identity.clientKeyId, identity.slotId, identity.upstreamId, identity.keyAlias, identity.model, identity.role, identity.backup]);
}

function aggregate(days: DailyCharges[]): ChargeRow[] {
  const output = new Map<string, ChargeRow>();
  for (const { rows } of days) {
    for (const row of rows) {
      const key = rowKey(row);
      const entry = output.get(key);
      if (!entry) {
        output.set(key, { ...row });
        continue;
      }
      for (const field of ["calls", "failures", "skipped", "measured", "priced", "unpricedSuccesses", "input", "output", "cached"] as const) {
        entry[field] += row[field];
      }
      if (row.unpricedFailures) entry.unpricedFailures = (entry.unpricedFailures ?? 0) + row.unpricedFailures;
      if (row.referenceUsd !== undefined) entry.referenceUsd = (entry.referenceUsd ?? 0) + row.referenceUsd;
      if (row.estimatedUsd !== undefined) entry.estimatedUsd = (entry.estimatedUsd ?? 0) + row.estimatedUsd;
      entry.upstreamName = row.upstreamName;
    }
  }
  return [...output.values()].sort((a, b) => b.calls - a.calls);
}

interface DailyCharges {
  date: string;
  rows: ChargeRow[];
}

interface BillingData {
  version: 1;
  revision: string;
  salt: string;
  policy: BudgetPolicy;
  days: DailyCharges[];
}

export class UsageBudgetStore {
  private readonly path: string;
  private data: BillingData = {
    version: 1, revision: randomUUID(), salt: randomBytes(32).toString("hex"),
    policy: { prices: [], slots: [] }, days: [],
  };
  private readBalance?: (upstreamId: string, keyIndex: number) => ProviderBalance | undefined;
  private readonly reservations = new Set<{ slotId: string; date: string; amount: number }>();
  private readFailed = false;
  private writeFailed = false;

  constructor(dataDir: string) {
    this.path = join(dataDir, "usage-budget.json");
    try {
      const saved = JSON.parse(readFileSync(this.path, "utf8")) as BillingData;
      if (saved.version !== 1 || !saved.revision || !saved.salt || !Array.isArray(saved.days)) throw new Error("Invalid billing file");
      for (const day of saved.days) {
        if (!Array.isArray(day.rows) || !/^\d{4}-\d\d-\d\d$/.test(day.date)) throw new Error("Invalid billing date");
        for (const row of day.rows) {
          if (!row.slotId || !Number.isSafeInteger(row.calls) || !Number.isSafeInteger(row.priced) ||
              (row.referenceUsd !== undefined && (!Number.isFinite(row.referenceUsd) || row.referenceUsd < 0)) ||
              (row.priced && (!Number.isFinite(row.estimatedUsd) || row.estimatedUsd! < 0))) throw new Error("Invalid billing row");
          row.unpricedSuccesses ??= Math.max(0, row.calls - row.failures - row.priced);
        }
      }
      this.data = { ...saved, policy: policyFrom(saved.policy) };
    } catch (error) {
      // Corrupt restrictions must never silently become an unrestricted policy.
      if (!isMissing(error)) this.readFailed = true;
    }
  }

  setBalanceReader(reader: (upstreamId: string, keyIndex: number) => ProviderBalance | undefined) {
    this.readBalance = reader;
  }

  private save(next: BillingData) {
    if (this.readFailed) throw new UpstreamError(503, messages.storage);
    atomicWrite(this.path, JSON.stringify(next));
    this.data = next;
    this.writeFailed = false;
  }

  update(input: unknown) {
    const body = object(input);
    if (body.revision !== this.data.revision) throw new UpstreamError(409, "Usage policy changed. Reload before saving.");
    this.save({ ...this.data, policy: policyFrom(body.policy), revision: randomUUID() });
  }

  clear() {
    this.save({ ...this.data, days: [] });
  }

  private alias(upstreamId: string, key: string) {
    if (!key.trim()) return "—";
    const digest = createHmac("sha256", this.data.salt).update(JSON.stringify([upstreamId, key.trim()])).digest("hex");
    return "K-" + digest.slice(0, 12);
  }

  private totals(slotId: string, date: string) {
    const rows = this.data.days.find(d => d.date === date)?.rows.filter(r => r.slotId === slotId) ?? [];
    let pending = 0;
    for (const r of this.reservations) if (r.slotId === slotId && r.date === date) pending += r.amount;
    const spent = rows.some(r => r.priced) ? rows.reduce((sum, r) => sum + (r.estimatedUsd ?? 0), 0) : undefined;
    // Explicit refusals (e.g. 429) do not block authorized backup. Unresolved charges do.
    return { slotId, spent, pending, unknown: rows.some(r => r.unpricedSuccesses > 0 || !!r.unpricedFailures) };
  }

  report(period: StatsPeriod, routes: RoutesConfig, upstreams: UpstreamProfile[]): UsageBudgetReport {
    const cutoff = dayKey({ day: 0, week: 6, month: 29, year: 364 }[period]);
    const rows = aggregate(this.data.days.filter(day => day.date >= cutoff));
    const today = routes.slots.map(s => this.totals(s.slotId, dayKey()));
    const slots = routes.slots.map(s => ({
      slotId: s.slotId, displayName: s.displayName, backups: s.targets.slice(1).map(t => t.upstreamId).concat(
        routes.fallbacks?.failure && s.targets.length === 1 && s.kind !== "orchestrator" && !s.synergy?.enabled &&
        s.inheritFailure !== false && (s.targets[0]?.upstreamId !== routes.fallbacks.failure.upstreamId ||
          s.targets[0].model !== routes.fallbacks.failure.model) ? [routes.fallbacks.failure.upstreamId] : []),
    }));
    const targets = routes.slots.flatMap(s => [
      ...s.targets, ...(s.visionFallback ? [s.visionFallback] : []), ...getAuxiliaryRoles(s.synergy).map(r => r.target),
    ]);
    for (const target of Object.values(routes.fallbacks ?? {})) if (target) targets.push(target);
    const providers = upstreams.map(u => {
      const models = new Set([u.defaultModel, ...(u.enabledModels ?? [])]);
      for (const t of targets) if (t.upstreamId === u.id && t.model) models.add(parseModelEffort(t.model).slotId);
      for (const row of rows) if (row.upstreamId === u.id) models.add(row.model);
      return { id: u.id, name: u.name, aliases: keysOfUpstream(u).map(key => this.alias(u.id, key)),
        models: [...models].filter((name): name is string => !!name) };
    });
    return {
      revision: this.data.revision, policy: structuredClone(this.data.policy), slots, providers, today, rows,
      persistenceFailed: this.readFailed || this.writeFailed,
    };
  }

  private record(identity: ChargeIdentity, call: UsageCall, date: string) {
    if (this.readFailed) return;
    let day = this.data.days.find(d => d.date === date);
    if (!day) {
      const cutoff = dayKey(364);
      this.data.days = this.data.days.filter(d => d.date >= cutoff);
      day = { date, rows: [] };
      this.data.days.push(day);
    }
    const key = rowKey(identity);
    let row = day.rows.find(r => rowKey(r) === key);
    if (!row) {
      row = { ...identity, calls: 0, failures: 0, skipped: 0, measured: 0, priced: 0, unpricedSuccesses: 0, input: 0, output: 0, cached: 0 };
      day.rows.push(row);
    }
    addUsage(row, call);
    // A failed disk write must not replay a completed upstream call. Keep the in-memory charge until recovery.
    try { this.save(this.data); } catch { this.writeFailed = true; }
  }

  meter(slotId: string, defaultLimit: number, calls: UsageCall[], client: Pick<ChargeIdentity,"clientKeyId"|"clientName"> = {}): UsageMeter {
    return (target, body, outputLimit) => {
      const date = dayKey();
      const { upstream, model } = target;
      const identity: ChargeIdentity = {
        ...client, slotId, upstreamId: upstream.id, upstreamName: upstream.name, model, backup: !!target.backup,
        keyAlias: this.alias(upstream.id, upstream.apiKey), role: target.billingRole ?? "primary",
      };
      const call: UsageCall = { ...identity, elapsedMs: 0 };
      calls.push(call);
      const deny = (reason: SkipReason): never => {
        call.skipped = reason;
        this.record(identity, call, date);
        throw new BudgetDeclined(reason);
      };
      const policy = this.data.policy.slots.find(s => s.slotId === slotId);
      const price = this.data.policy.prices.find(p => p.upstreamId === upstream.id && p.model === model);
      if (this.readFailed) deny("storage");
      if (identity.backup && (target.afterExhaustion || policy?.allowedBackups) &&
          !policy?.allowedBackups?.includes(upstream.id)) deny("pool");
      if (this.readBalance?.(upstream.id, target.keyIndex ?? 0)?.exhausted) deny("exhausted");

      const budget = policy?.dailyLimit;
      const enforced = budget !== undefined && (policy?.onLimit === "stop" || identity.backup);
      let forecast = 0;
      if (budget !== undefined && price) {
        const limit = outputLimit ?? body.generationConfig?.maxOutputTokens ?? defaultLimit;
        forecast = priced(price, estimateGenAITokens(body), Number.isSafeInteger(limit) && limit > 0 ? limit : defaultLimit);
      }
      if (enforced) {
        if (this.writeFailed) deny("storage");
        if (!price) deny("unpriced");
        const totals = this.totals(slotId, date);
        if (totals.unknown) deny("unknown-usage");
        if ((totals.spent ?? 0) + totals.pending + forecast > budget || (totals.spent ?? 0) >= budget) deny("limit");
      }
      // Reserve projected concurrent spend before the first network await.
      const reservation = { slotId, date, amount: forecast };
      this.reservations.add(reservation);
      const start = performance.now();
      return (statusCode, usage) => {
        if (!this.reservations.delete(reservation)) return;
        call.elapsedMs = Math.round(performance.now() - start);
        call.statusCode = statusCode;
        const measured = measuredTokens(usage);
        if (measured) {
          call.usage = measured;
          const ref = estimateReferenceUsd(model, measured, { timestamp: new Date().toISOString() });
          if (ref) {
            call.referenceUsd = ref.usd;
            if (ref.tier) call.priceTier = ref.tier;
          }
          if (price) call.estimatedUsd = priced(price, measured.promptTokenCount, measured.candidatesTokenCount, measured.cachedContentTokenCount, measured.cacheCreationInputTokenCount);
        }
        this.record(identity, call, date);
      };
    };
  }
}

function measuredTokens(usage?: GenAIUsageMetadata): GenAIUsageMetadata | undefined {
  if (!usage) return;
  const {
    promptTokenCount: input,
    candidatesTokenCount: output,
    totalTokenCount: total,
    cachedContentTokenCount: cached = 0,
    cacheCreationInputTokenCount: cacheCreate = 0,
  } = usage;
  if (![input, output, total, cached, cacheCreate].every(n => Number.isSafeInteger(n) && n >= 0) ||
      total <= 0 || input + output === 0 || cached + cacheCreate > input || total < input + output) return;
  // Some protocols report reasoning separately from visible output, others include it in completion tokens.
  return {
    promptTokenCount: input,
    candidatesTokenCount: total - input,
    totalTokenCount: total,
    cachedContentTokenCount: cached,
    ...(cacheCreate > 0 ? { cacheCreationInputTokenCount: cacheCreate } : {}),
  };
}
