import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, unlinkSync } from "node:fs";
import { isAbsolute, join, win32 } from "node:path";
import { agentIds } from "./agent-api.js";
import { readImage } from "./agent-files.js";
import { atomicWrite, object } from "./atomic.js";
import type { DispatchChallenge, DispatchVerification, HeadlessControl } from "./dispatch-api.js";
import { readHeadlessAccess } from "./headless-access.js";

// Shared with agent_dispatch.verification. Only the local desktop issues codes
// and selects the last accepted receipt. CLI and MCP can only return a check.
const pendingFile = "dispatch-verification.json";
const lastFile = "dispatch-last-verification.json";
const ttl = 300_000;
const maxAge = 7 * 86_400_000;
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const receiptFile = (key: string) => `dispatch-verified-${key}.json`;
const invalid = () => Error("Invalid Dispatch verification");
const validCode = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{24}$/.test(value);
const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const validScope = (value: unknown): value is string => process.platform === "win32"
  ? typeof value === "string" && /^[a-f0-9]{64}:[a-f0-9]{64}$/.test(value) : digest(value);
const time = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

// Python and Node can disagree about Windows file IDs and path casing.
// Share a normalized absolute path and integer 100 ns ticks. Keep the file
// identity check inside the desktop, including for changes within one tick.
export function windowsScope(
  dir: string, file: {mtimeNs: bigint; ino: bigint} | undefined, policy: Record<HeadlessControl, boolean>,
): string {
  if (!/^[a-z]:[\\/]/i.test(dir)) throw invalid();
  const root = win32.resolve(dir).toLowerCase();
  const stamp = file ? String(file.mtimeNs / 100n) : "";
  const shared = hash(JSON.stringify([root, stamp, policy.enabled, policy.api, policy.agents]));
  return shared + ":" + hash(String(file?.ino ?? ""));
}

function scope(dir: string): string {
  const info = lstatSync(dir);
  if (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o022)))) throw invalid();
  const policy = readHeadlessAccess(dir);
  const file = policy.configured ? lstatSync(join(dir, "dispatch-access.json"), {bigint:true}) : undefined;
  if (process.platform === "win32") return windowsScope(dir, file, policy);
  const stamp = file ? `${file.mtimeNs}:${file.ino}` : "";
  return hash(JSON.stringify([realpathSync.native(dir), stamp, policy.enabled, policy.api, policy.agents]));
}

function read(dir: string, file: string) {
  const image = readImage(dir, file, 1024);
  if (!image) return;
  if (process.getuid && (image.mode & 0o077)) throw invalid();
  try {
    const data = object(JSON.parse(image.text));
    // Both writers use compact JSON. Reject duplicates and noncanonical numbers.
    if (image.text !== JSON.stringify(data)) throw invalid();
    return data;
  } catch { throw invalid(); }
}

interface Check { challenge: string; scope: string; createdAt: number; project?: string }

function binding(record: Record<string, unknown>) {
  if (!Object.hasOwn(record, "project")) return {};
  if (!digest(record.project)) throw invalid();
  return {project: record.project};
}

function receipt(dir: string, check: Check, current: string, now: number): DispatchVerification["last"] {
  const data = read(dir, receiptFile(check.challenge));
  if (!data) return;
  const {source, agent, version, verifiedAt} = data;
  if (Object.keys(data).length !== (check.project ? 8 : 7) || data.project !== check.project ||
      data.challenge !== check.challenge ||
      data.scope !== check.scope || data.createdAt !== check.createdAt ||
      (source !== "cli" && source !== "mcp") || typeof agent !== "string" ||
      (agent && !agentIds.some(id => id === agent)) ||
      typeof version !== "string" || !/^\d{1,3}\.\d{1,3}\.\d{1,3}(?:rc\d{1,3})?$/.test(version) ||
      !time(verifiedAt) || verifiedAt > now || verifiedAt < check.createdAt ||
      verifiedAt >= check.createdAt + ttl) throw invalid();
  return {source, agent, verifiedAt, ...binding(data), stale:check.scope !== current || now - verifiedAt >= maxAge};
}

export function readVerification(dir: string): DispatchVerification {
  if (!isAbsolute(dir)) throw invalid();
  const pending = read(dir, pendingFile);
  let previous = read(dir, lastFile);
  if (!pending && !previous) return {};
  const current = scope(dir);
  const now = Date.now();
  const result: DispatchVerification = {};
  if (previous) {
    const {challenge, createdAt, scope} = previous;
    const bound = binding(previous);
    if (Object.keys(previous).length !== (bound.project ? 4 : 3) || !digest(challenge) || !time(createdAt) || !validScope(scope)) throw invalid();
    const last = receipt(dir, {challenge, createdAt, scope, ...bound}, current, now);
    if (last) result.last = last;
    else previous = undefined; // No evidence remains. A new check may replace the index.
  }
  if (pending) {
    const {code, createdAt, scope} = pending;
    const bound = binding(pending);
    if (Object.keys(pending).length !== (bound.project ? 4 : 3) || !validCode(code) || !time(createdAt) || !validScope(scope)) throw invalid();
    const check = {challenge:hash(code), createdAt, scope, ...bound};
    const last = receipt(dir, check, current, now);
    if (last) {
      // Keep the exclusive response as the replay guard. Discard the raw
      // code, and retire only the prior receipt named by our previous index.
      atomicWrite(join(dir, lastFile), JSON.stringify(check));
      result.last = last;
      if (previous && previous.challenge !== check.challenge) {
        unlinkSync(join(dir, receiptFile(String(previous.challenge))));
      }
    } else if (current === scope && createdAt <= now && now < createdAt + ttl) {
      result.pending = {code, expiresAt:createdAt + ttl, ...bound};
      return result;
    }
    unlinkSync(join(dir, pendingFile));
  }
  return result;
}

export function beginVerification(dir: string, project?: unknown): DispatchChallenge {
  const bound = project === undefined ? {} : binding({project});
  if (!isAbsolute(dir)) throw invalid();
  mkdirSync(dir, {recursive:true, mode:0o700});
  readVerification(dir);
  const code = randomBytes(12).toString("hex");
  const createdAt = Date.now();
  // Python validates the exact bytes using encode_json(sort_keys=True).
  atomicWrite(join(dir, pendingFile), JSON.stringify({code, createdAt, ...bound, scope:scope(dir)}));
  return {code, expiresAt:createdAt + ttl, ...bound};
}

export function cancelVerification(dir: string, code: unknown): void {
  if (!validCode(code)) throw invalid();
  if (readVerification(dir).pending?.code === code) unlinkSync(join(dir, pendingFile));
}
