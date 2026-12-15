import { resolveDesktopRoute } from "./desktop-catalog.js";
import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { discoverableModels, discoverableSlots, parseModelEffort } from "../sanitizer/effort.js";
import type { ModelSlot } from "../types.js";
import { matchesToken } from "./access.js";
import { atomicWrite, isMissing, jsonText, object } from "./atomic.js";

interface Grant {
  id: string;
  name: string;
  /** For a live catalog key these IDs describe issuance only. */
  slotIds: string[];
  allSlots?: true;
  claudeDesktop?: true;
  temporary?: true;
  createdAt: string;
}
interface Activity {
  lastUsedAt?: string;
  firstRequestAt?: string;
  firstModel?: string;
  lastSuccessAt?: string;
  lastModel?: string;
  lastRequestAt?: string;
  lastStatus?: number;
}
export type ClientKey = Grant & Activity;
export type ClientVerification =
  | { kind: "invalid" }
  | { kind: "shared" | "scoped"; models: string[]; clientKeyId?: string };

const idPattern = /^[0-9a-f]{24}$/;
const tokenPattern = /^mrg_([0-9a-f]{24})_[A-Za-z0-9_-]{43}$/;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export function clientModels(slots: ModelSlot[], grant?: Grant) {
  // Resolve reserved-ID collisions against the entire configuration before filtering.
  const models = discoverableModels(slots);
  return grant && !grant.allSlots ? models.filter(m => grant.slotIds.includes(parseModelEffort(String(m.modelId)).slotId)) : models;
}

export function permittedModel(slots: ModelSlot[], grant: Grant, model: string): string | undefined {
  if (grant.claudeDesktop && grant.allSlots) {
    const resolved = resolveDesktopRoute(clientModels(slots, grant).map(m => String(m.modelId)), model);
    if (!resolved) return;
    model = resolved;
  }
  const { slotId, effort } = parseModelEffort(model);
  if (!grant.allSlots && !grant.slotIds.includes(slotId)) return;
  const canonical = effort ? slotId + "@effort-" + effort : slotId;
  if (effort && slots.some(s => s.slotId === model)) return;
  return clientModels(slots, grant).some(m => m.modelId === canonical) ? canonical : undefined;
}

// Credentials and activity are separate so a late stream completion can never
// re-create a revoked key, even when two local gateway processes share a folder.
export class ClientKeyStore {
  private readonly directory: string;

  constructor(dataDir: string) {
    this.directory = join(dataDir, "client-keys");
  }

  private path(id: string, activity = false) {
    if (!idPattern.test(id)) throw Error("Invalid client ID");
    return join(this.directory, id + (activity ? ".activity.json" : ".json"));
  }

  private read(id: string): (Grant & { hash: string }) | undefined {
    try {
      const record = object(JSON.parse(readFileSync(this.path(id), "utf8")));
      const { name, hash, slotIds, createdAt } = record;
      if (record.id !== id || typeof name !== "string" || typeof hash !== "string" ||
          typeof createdAt !== "string" || !Array.isArray(slotIds) || !slotIds.every(s => typeof s === "string") ||
          (record.temporary !== undefined && record.temporary !== true)) {
        throw Error("Invalid client key record");
      }
      return { id, name, slotIds, createdAt, hash, ...(record.allSlots === true && { allSlots: true as const,
        ...(record.claudeDesktop === true && { claudeDesktop: true as const }) }),
        ...(record.temporary === true && { temporary: true as const }) };
    } catch (e) {
      if (!isMissing(e)) throw e;
    }
  }

  private activity(id: string): Activity {
    try {
      const { lastUsedAt, firstRequestAt, firstModel, lastSuccessAt, lastModel, lastRequestAt, lastStatus } =
        JSON.parse(readFileSync(this.path(id, true), "utf8")) as Activity;
      return { lastUsedAt, firstRequestAt, firstModel, lastSuccessAt, lastModel, lastRequestAt, lastStatus };
    } catch { return {}; }
  }

  // Isolate status lookups from other grants, which may be unreadable or damaged.
  get(id: string): ClientKey | undefined {
    const record = this.read(id);
    if (!record) return;
    const { hash: _hash, ...grant } = record;
    return { ...grant, ...this.activity(id) };
  }

  list(): ClientKey[] {
    let files: string[];
    try { files = readdirSync(this.directory); }
    catch (e) { if (isMissing(e)) return []; throw e; }
    const keys: ClientKey[] = [];
    for (const file of files) {
      if (!/^[0-9a-f]{24}\.json$/.test(file)) continue;
      const key = this.get(file.slice(0, -5));
      if (key) keys.push(key);
    }
    return keys.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  create(input: unknown, slots: ModelSlot[], beforeWrite?: (issued: {key: string; client: Grant}) => void,
    options?: {temporary?: boolean}) {
    // An explicit slot allowlist stays fixed, even when it happens to include every slot today.
    return this.issue(input, slots, false, beforeWrite, false, options?.temporary);
  }

  createForCatalog(name: string, slots: ModelSlot[], beforeWrite?: (issued: {key: string; client: Grant}) => void,
    options?: {claudeDesktop?: boolean; temporary?: boolean}) {
    const slotIds = discoverableSlots(slots).groups.map(g => g.slot.slotId);
    return this.issue({name, slotIds}, slots, true, beforeWrite, options?.claudeDesktop, options?.temporary);
  }

  private issue(input: unknown, slots: ModelSlot[], allSlots: boolean, beforeWrite?: (issued: {key: string; client: Grant}) => void,
    claudeDesktop = false, temporary = false) {
    const { name, slotIds } = object(input);
    const allowed = new Set(discoverableSlots(slots).groups.map(g => g.slot.slotId));
    if (typeof name !== "string" || !name.trim() || name.length > 60 || /[\x00-\x1f\x7f]|mrg_|[0-9a-f]{48}/i.test(name) ||
        !Array.isArray(slotIds) || !slotIds.length || !slotIds.every(id => typeof id === "string" && allowed.has(id))) {
      throw Error("Invalid client name or slot selection");
    }
    const id = randomBytes(12).toString("hex");
    const key = "mrg_" + id + "_" + randomBytes(32).toString("base64url");
    const client: Grant = { id, ...(allSlots && { allSlots: true, ...(claudeDesktop && { claudeDesktop:true }) }),
      ...(temporary && { temporary: true }), name: name.trim(), slotIds: [...new Set<string>(slotIds)], createdAt: new Date().toISOString() };
    // Journal the grant before it can become active, even across a process crash.
    beforeWrite?.({key, client});
    atomicWrite(this.path(id), jsonText({ ...client, hash: digest(key) }), true);
    return { key, client };
  }

  authenticate(key?: string): Grant | undefined {
    if (!key) return;
    const id = tokenPattern.exec(key)?.[1];
    if (!id) return;
    const record = this.read(id);
    if (!record || !matchesToken(digest(key), record.hash)) return;
    const { hash: _hash, ...grant } = record;
    return grant;
  }

  revokeTemporary() {
    let files: string[];
    try { files = readdirSync(this.directory); }
    catch (e) { if (isMissing(e)) return; throw e; }
    for (const file of files) {
      if (!/^[0-9a-f]{24}\.json$/.test(file)) continue;
      const id = file.slice(0, -5);
      try {
        if (this.read(id)?.temporary) this.revoke(id);
      } catch { /* A damaged or busy record must not block the remaining cleanup. */ }
    }
  }

  active(id: string) { return !!this.read(id); }

  note(id: string, status?: number, model?: string) {
    try {
      if (!this.active(id)) return;
      const activity = this.activity(id);
      const now = new Date().toISOString();
      activity.lastUsedAt = now;
      if (status !== undefined) {
        activity.lastStatus = status;
        activity.lastRequestAt = now;
        if (model && status >= 200 && status < 300) {
          activity.firstRequestAt ??= now;
          activity.firstModel ??= model;
          activity.lastSuccessAt = now;
          activity.lastModel = model;
        }
      }
      atomicWrite(this.path(id, true), jsonText(activity));
    } catch { /* Activity reporting is best-effort. Never retry a completed inference. */ }
  }

  revoke(id: string): boolean {
    try { unlinkSync(this.path(id)); }
    catch (e) { if (isMissing(e)) return false; throw e; }
    try { unlinkSync(this.path(id, true)); } catch { /* No access is possible without the grant. */ }
    return true;
  }
}
