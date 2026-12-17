import { createHash } from "node:crypto";
import { UpstreamError } from "../adapters/shared.js";
import { object } from "../config/atomic.js";
import { DEFAULT_SANITIZER_FLAGS, type ModelHint, type UpstreamProfile, type UpstreamProtocol } from "../types.js";
import { importRevision } from "./import-plan.js";
import { type BridgeStore, isLoopbackService, isPlaceholder, maskedUrl, validateUpstreams } from "./store.js";

export type Account = {
  sourceId: string;
  name: string;
  baseUrl: string;
  protocol: UpstreamProtocol;
  apiKey: string;
  defaultModel?: string;
  enabledModels?: string[];
  modelHints?: Record<string, ModelHint>;
};
export type AccountChoice = {
  sourceId: string;
  action?: "separate" | "skip" | "pool";
  poolId?: string;
  fingerprint?: string;
};
export type AccountMatch = {
  fingerprint: string;
  alreadyExists: boolean;
  duplicateOf?: string;
  poolTargets: { id: string; name: string }[];
};
export type ImportOutcome = {
  sourceId: string;
  action: "added" | "pooled" | "skipped";
  reason?: "duplicate" | "excluded" | "missing" | "incompatible" | "invalid";
  providerId?: string;
};

export function readChoice(input: unknown): AccountChoice {
  const row = object(input);
  if (typeof row.sourceId !== "string" ||
      (row.action !== undefined && !["separate", "skip", "pool"].includes(String(row.action))) ||
      (row.poolId !== undefined && typeof row.poolId !== "string") ||
      (row.fingerprint !== undefined && typeof row.fingerprint !== "string")) {
    throw new Error("Invalid import choice");
  }
  return { sourceId: row.sourceId, action: row.action as AccountChoice["action"], poolId: row.poolId, fingerprint: row.fingerprint };
}

function endpoint(item: Pick<Account, "baseUrl" | "protocol">) {
  const url = new URL(item.baseUrl);
  return item.protocol + "|" + url.origin + url.pathname.replace(/\/+$/, "") + url.search;
}

function keys(item: Pick<UpstreamProfile, "apiKey" | "apiKeys">) {
  return [...new Set([item.apiKey, ...(item.apiKeys ?? [])].map(key => key.trim()).filter(Boolean))];
}

function sourceTag(item: Account) {
  // Clipboard row numbers change between pastes. Match them by endpoint, key and model instead.
  if (item.sourceId.startsWith("paste-")) return undefined;
  return createHash("sha256").update(item.sourceId).digest("hex");
}

function duplicate(item: Account, available: UpstreamProfile[]) {
  const source = sourceTag(item);
  return available.find(u => {
    if (source && u.importSources?.includes(source)) return true;
    if (endpoint(u) !== endpoint(item)) return false;
    if (item.apiKey ? !keys(u).includes(item.apiKey) : !!u.apiKey) return false;
    return u.defaultModel === item.defaultModel || !!(item.defaultModel && u.apiKeys?.length && u.enabledModels?.includes(item.defaultModel));
  });
}

function poolCompatible(account: Account, candidate: Account | UpstreamProfile) {
  return endpoint(account) === endpoint(candidate) && !!account.apiKey && !!candidate.apiKey &&
    account.apiKey !== candidate.apiKey &&
    !isPlaceholder(account.apiKey) && !isPlaceholder(candidate.apiKey) &&
    !("repair" in candidate && candidate.repair) && !("customHeaders" in candidate && candidate.customHeaders);
}

function fingerprint(item: Account, current: UpstreamProfile[]) {
  return importRevision([item.sourceId, item.name, item.protocol, item.baseUrl, item.apiKey,
    item.defaultModel, item.enabledModels, item.modelHints, current]);
}

export function previewAccounts<T extends Account>(accounts: T[], existing: UpstreamProfile[]) {
  return accounts.map((account, index) => {
    const { apiKey: _secret, ...publicFields } = account;
    const previous = accounts.slice(0, index);
    const duplicateOf = previous.find(a => endpoint(a) === endpoint(account) &&
      a.defaultModel === account.defaultModel && a.apiKey === account.apiKey)?.sourceId;
    const poolTargets = [
      ...existing.filter(u => poolCompatible(account, u)).map(u => ({ id: "provider:" + u.id, name: u.name + " · " + u.id })),
      ...previous.flatMap((a, i) => poolCompatible(account, a) && !duplicate(a, existing)
        ? [{ id: "source:" + a.sourceId, name: "#" + (i + 1) + " · " + a.name }] : []),
    ];
    return {
      ...publicFields, duplicateOf, baseUrl: maskedUrl(account.baseUrl),
      alreadyExists: !!duplicate(account, existing),
      fingerprint: fingerprint(account, existing), poolTargets,
    };
  });
}

function nextId(account: Account, current: UpstreamProfile[]) {
  const source = account.sourceId.startsWith("paste-")
    ? account.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "imported"
    : account.sourceId.replace(/::/g, "-").replace(/[^a-zA-Z0-9_-]+/g, "-");
  const slug = source.slice(0, 64);
  const ids = new Set(current.map(u => u.id));
  let id = slug;
  for (let i = 2; ids.has(id); i++) id = slug.slice(0, 54) + "-" + i;
  return id;
}

export function applyAccounts(store: BridgeStore, accounts: Account[], choices: AccountChoice[]) {
  const existing = store.getUpstreams().upstreams;
  const next = structuredClone(existing);
  const outcomes: ImportOutcome[] = [];
  const created = new Map<string, UpstreamProfile>();
  const selected = new Map(choices.map(choice => [choice.sourceId, choice]));
  for (const item of accounts) {
    const { sourceId } = item;
    const choice = selected.get(sourceId);
    if (!choice) continue;
    selected.delete(sourceId);
    if (choice.action === "skip" || duplicate(item, next)) {
      outcomes.push({ sourceId, action: "skipped", reason: choice.action === "skip" ? "excluded" : "duplicate" });
      continue;
    }
    if (choice.fingerprint && choice.fingerprint !== fingerprint(item, existing)) {
      throw new UpstreamError(409, "Provider configuration changed. Preview again.");
    }
    const source = sourceTag(item);
    if (choice.action === "pool") {
      const id = choice.poolId ?? "";
      const pool = id.startsWith("source:") ? created.get(id.slice(7)) : next.find(u => "provider:" + u.id === id);
      if (!pool || !poolCompatible(item, pool)) {
        outcomes.push({ sourceId, action: "skipped", reason: "incompatible" });
        continue;
      }
      pool.apiKeys = [...new Set([...keys(pool), item.apiKey])];
      pool.enabledModels = [...new Set([pool.defaultModel, ...(pool.enabledModels ?? []), item.defaultModel,
        ...(item.enabledModels ?? [])].filter((model): model is string => !!model))];
      // Pooling adds credentials. It must not replace settings on an existing model.
      if (item.modelHints) pool.modelHints = { ...item.modelHints, ...pool.modelHints };
      if (source) pool.importSources = [...(pool.importSources ?? []), source];
      outcomes.push({ sourceId, action: "pooled", providerId: pool.id });
      continue;
    }
    const url = new URL(item.baseUrl);
    const added: UpstreamProfile = {
      id: nextId(item, next),
      name: item.sourceId.startsWith("cc::") ? item.name + " (CC Switch)" : item.name,
      protocol: item.protocol, baseUrl: item.baseUrl, apiKey: item.apiKey,
      defaultModel: item.defaultModel, enabledModels: item.enabledModels, modelHints: item.modelHints,
      ...(source ? { importSources: [source] } : {}),
      ...(isLoopbackService(url) && url.port === "11434" ? { allowUnauthenticated: true } : {}),
      enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
    };
    const safe = validateUpstreams({ version: 1, upstreams: [added] }, undefined, true).upstreams[0]!;
    next.push(safe);
    created.set(sourceId, safe);
    outcomes.push({ sourceId, action: "added", providerId: added.id });
  }
  for (const sourceId of selected.keys()) outcomes.push({ sourceId, action: "skipped", reason: "missing" });
  const skipped = outcomes.filter(row => row.action === "skipped").length;
  const imported = outcomes.length - skipped;
  if (imported) store.setUpstreams({ version: 1, upstreams: next });
  return { imported, skipped, outcomes, upstreams: store.getMaskedUpstreams().upstreams };
}
