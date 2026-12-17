import { createHash } from "node:crypto";
import { lstatSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { applyEdits, modify, parseTree, type Node } from "jsonc-parser";
import { atomicWrite, isMissing, jsonText, object } from "./atomic.js";
import { hasPendingRecovery, protectedRemove, protectedWrite } from "./protected-file.js";

export class TakeoverConflict extends Error {
  constructor() { super("External configuration changed"); }
}
type Config = Record<string, unknown>;
const fields = ["gateway", "models"] as const;
const hash = (raw: string) => createHash("sha256").update(raw).digest("hex");
const revision = (raw?: string) => raw === undefined ? "missing" : hash(raw);
const valueHash = (value: unknown) => revision(JSON.stringify(value));

// JSON.parse alone silently accepts duplicate keys and rounds unsafe numbers.
// Reject ambiguous input before mapping a typed patch back into the document.
export function bridgeDocument(raw?: string): Config {
  if (raw === undefined) return {};
  const data = object(JSON.parse(raw));
  function inspect(node: Node) {
    if (node.type === "object") {
      const keys = node.children!.map(entry => entry.children![0]!.value);
      if (keys.length !== new Set(keys).size) throw new TakeoverConflict();
    }
    if (node.type === "number" && (!Number.isFinite(node.value) || (Number.isInteger(node.value) && !Number.isSafeInteger(node.value)))) throw new TakeoverConflict();
    for (const child of node.children ?? []) inspect(child);
  }
  const tree = parseTree(raw);
  if (!tree) throw new TakeoverConflict();
  inspect(tree);
  return data;
}

export function patchBridge(raw: string | undefined, desired: Config): string {
  if (!raw) return jsonText(desired);
  const before = bridgeDocument(raw);
  let result = raw;
  for (const key of fields) {
    if (valueHash(before[key]) !== valueHash(desired[key])) {
      result = applyEdits(result, modify(result, [key], desired[key], {}));
    }
  }
  const check = bridgeDocument(result);
  if (fields.some(key => valueHash(check[key]) !== valueHash(desired[key]))) throw new TakeoverConflict();
  return result;
}

export type BridgeSession = {
  version: 1;
  path: string; // Digest only. Never persist a second copy of the bridge token.
  original: string;
  mode: number;
  written: string;
  gateway: string;
  models: string;
  keepExternal: boolean;
};
type Pending = { path: string; before: string; after: string; next: BridgeSession | null };
const validHash = (value: unknown) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const validRevision = (value: unknown) => value === "missing" || validHash(value);
function validate(session: BridgeSession, path: string) {
  if (!session || session.version !== 1 || session.path !== path ||
      !validHash(session.written) || !validRevision(session.gateway) || !validRevision(session.models) ||
      typeof session.keepExternal !== "boolean" || typeof session.original !== "string" ||
      !Number.isInteger(session.mode) || session.mode < 0 || session.mode > 0o777)
    throw new TakeoverConflict();
  return session;
}
export function restorable(session: BridgeSession, current: Config, original: Config) {
  return fields.every(key => {
    const now = valueHash(current[key]);
    return session[key] === now || now === valueHash(original[key]);
  });
}

function read(path: string) {
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.nlink !== 1) throw new TakeoverConflict();
    return readFileSync(path, "utf8");
  } catch (e) { if (!isMissing(e)) throw e; }
}
function clear(path: string) {
  try { unlinkSync(path); } catch (e) { if (!isMissing(e)) throw e; }
}

// A pending record is durable before the external file changes. After a
// process exit, reconcile only a known pre/post image. Never guess on drift.
export class BridgeJournal {
  private readonly sessionPath: string;
  private readonly pendingPath: string;
  private readonly marker: string;
  private readonly pathId: string;
  constructor(private data: string, private path: string) {
    this.sessionPath = join(data, "bridge-session.json");
    this.pendingPath = join(data, "bridge-pending.json");
    this.marker = join(data, "takeover.sha256");
    this.pathId = hash(path);
  }
  session(raw?: string): BridgeSession | undefined {
    if (hasPendingRecovery(this.path)) throw new TakeoverConflict();
    const pending = read(this.pendingPath);
    if (pending !== undefined) {
      const op: Pending = JSON.parse(pending);
      if (op.path !== this.pathId || !validRevision(op.before) || !validRevision(op.after) ||
          (op.next !== null && validate(op.next, this.pathId).written !== op.after)) throw new TakeoverConflict();
      // Recovery is intentionally limited to the journal. A read never writes the client.
      if (revision(raw) === op.after) this.finalize(op.next);
      else if (revision(raw) !== op.before) throw new TakeoverConflict();
      clear(this.pendingPath);
    }
    const stored = read(this.sessionPath);
    return stored === undefined ? undefined : validate(JSON.parse(stored), this.pathId);
  }
  private finalize(session: BridgeSession | null) {
    if (session) {
      atomicWrite(this.sessionPath, jsonText(session));
      atomicWrite(join(this.data, "backups", "previous.ref"), session.original);
      atomicWrite(this.marker, session.written + "\n");
    } else {
      clear(this.marker);
      clear(this.sessionPath);
    }
  }
  next(raw: string, original: string, mode: number, keepExternal: boolean): BridgeSession {
    const config = bridgeDocument(raw);
    return {version: 1, path: this.pathId, original, mode, written: hash(raw),
      gateway:valueHash(config.gateway), models:valueHash(config.models), keepExternal};
  }
  publish(before: string | undefined, after: string | undefined, next: BridgeSession | null,
          verify: () => void, mode = 0o600) {
    const op: Pending = {path:this.pathId, before:revision(before), after:revision(after), next};
    atomicWrite(this.pendingPath, jsonText(op), true);
    try {
      if (after === undefined) {
        if (before !== undefined) protectedRemove(this.path, before, verify);
      } else protectedWrite(this.path, before, after, verify, mode);
    } catch (error) {
      const issue = error instanceof Error && error.message;
      if (issue !== "interrupted") clear(this.pendingPath);
      if (issue === "changed" || issue === "interrupted") throw new TakeoverConflict();
      throw error;
    }
    if (read(this.path) !== after) throw new TakeoverConflict();
    this.finalize(next);
    clear(this.pendingPath);
  }
}
