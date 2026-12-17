/** Offline upgrade. Never infer a provider, a client login or a takeover from a dispatch grant. */
import { createHash } from "node:crypto";
import {
  copyFileSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { oldRoot as previous, retireIntegrations, retirementMarker } from "./legacy-integrations.js";

const allowed = new Set([
  "bridge.token", "client.token", "mcp.token", "vault.token", "admin.token",
  "balances.json", "capabilities.json", "capability-sidecars.json", "desktop-prefs.json",
  "desktop-version.txt", "language.txt", "routes.json", "upstreams.json", "usage-budget.json", "usage-stats.json",
  "key-alerts.json", "error-logs.jsonl", "request-history.json", "retention.json",
  "takeover.sha256", "bridge-session.json", "bridge-pending.json", "mcp-image-auto.flag",
]);
const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");

function regular(file: string, directory = false) {
  const st = lstatSync(file);
  if (!(directory ? st.isDirectory() : st.isFile() && st.nlink === 1) ||
      process.getuid && st.uid !== process.getuid()) throw Error("Unsafe legacy configuration");
}
function sameDirectory(root: string, suffix: string) {
  const dir = join(root, suffix);
  if (!existsSync(dir)) return false;
  if (lstatSync(dir).isSymbolicLink()) return false;
  regular(dir, true);
  return realpathSync(dir) === join(realpathSync(root), suffix);
}
function copy(from: string, to: string) {
  regular(from);
  copyFileSync(from, to, constants.COPYFILE_EXCL);
  if (!readFileSync(from).equals(readFileSync(to))) throw Error("Configuration changed during migration");
}
function copyFiles(root: string, dest: string, name: string, filter: RegExp) {
  const source = join(root, name);
  if (!existsSync(source)) return;
  if (!sameDirectory(root, name)) throw Error("Unsafe legacy directory");
  const out = join(dest, name);
  mkdirSync(out, { recursive: true, mode: 0o700 });
  for (const file of readdirSync(source)) {
    if (filter.test(file)) copy(join(source, file), join(out, file));
  }
}

const directories: [string,RegExp][] = [
  ["client-keys", /^[0-9a-f]{24}(?:\.activity)?\.json$/],
  ["versions", /^(?:[\w.-]+\.sealed|retention\.json)$/],
  ["backups", /^(?:[\w.-]+\.json|previous\.ref)$/],
];
function revision(root: string, earlyFormat = false) {
  regular(root, true);
  const paths = [...allowed, "dispatch-clients.json"].filter(name =>
    !(earlyFormat && name === "desktop-version.txt") && existsSync(join(root,name)));
  for (const [dir, filter] of directories) {
    if (!existsSync(join(root,dir))) continue;
    if (!sameDirectory(root,dir)) throw Error("Unsafe legacy directory");
    paths.push(...readdirSync(join(root,dir)).filter(n => filter.test(n)).map(n => join(dir,n)));
  }
  const items = paths.sort().map(name => {
    const file = join(root, name);
    regular(file);
    return [name, hash(readFileSync(file))];
  });
  return hash(Buffer.from(JSON.stringify(items)));
}

// Early 1.0.0 did not include the desktop version in its source hash.
// Always verify every gateway file, and never downgrade a v2 proof.
function matchesSource(root: string, fingerprint: string, hasProof: boolean) {
  return fingerprint === revision(root) || (!hasProof && fingerprint === revision(root, true));
}

const snapshotFile = /^[a-z0-9-]+\.json$/i;

function snapshotDigest(root: string, strict = false) {
  if (!sameDirectory(root, "agent-snapshots") || !sameDirectory(root, "agent-snapshots/local")) {
    throw Error("Unsafe client recovery snapshots");
  }
  const folder = join(root, "agent-snapshots", "local");
  const items = readdirSync(folder).sort().flatMap(name => {
    if (!snapshotFile.test(name)) {
      if (strict) throw Error("Conflicting client recovery snapshots");
      return [];
    }
    const path = join(folder, name);
    regular(path);
    return [[name, hash(readFileSync(path))]];
  });
  return items.length ? hash(Buffer.from(JSON.stringify(items))) : null;
}

function snapshots(appData: string, userData: string) {
  let root: string | undefined;
  let digest: string | null = null;
  for (const name of ["@agy-mirage/desktop", "Mirage", "agy-mirage"]) {
    const base = join(appData, name);
    if (!existsSync(join(base, "agent-snapshots", "local"))) continue;
    if (!sameDirectory(appData, name)) throw Error("Unsafe legacy profile");
    const candidate = snapshotDigest(base);
    if (!candidate) continue;
    if (digest && candidate !== digest) throw Error("Conflicting client recovery snapshots");
    root = base;
    digest = candidate;
  }
  if (existsSync(join(userData, "agent-snapshots", "local"))) {
    const live = snapshotDigest(userData, true);
    if (live && live !== digest) throw Error("Conflicting client recovery snapshots");
    if (live) root = undefined;
  }
  return {root, digest};
}

function migrateSnapshots(userData: string, state: ReturnType<typeof snapshots>) {
  const { root, digest } = state;
  if (!root) return;
  mkdirSync(userData, { recursive: true, mode: 0o700 });
  const dest = join(userData, "agent-snapshots");
  const stage = mkdtempSync(join(userData, ".snapshot-"));
  try {
    copyFiles(join(root, "agent-snapshots"), stage, "local", snapshotFile);
    mkdirSync(dest, { recursive: true, mode: 0o700 });
    if (!sameDirectory(userData, "agent-snapshots")) throw Error("Unsafe snapshot directory");
    if (snapshotDigest(root) !== digest) throw Error("Client recovery changed during migration");
    renameSync(join(stage, "local"), join(dest, "local"));
    if (snapshotDigest(userData, true) !== digest) throw Error("Client recovery copy differs");
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

function optionalFile(path: string) {
  try { regular(path); return true; } catch { return false; }
}
export function upgradeGateway(home: string, appData: string, userData: string) {
  const source = join(home, previous);
  const dest = join(home, ".dispatch");
  const archive = join(home, ".dispatch-archive-v1");
  const pending = join(dest, ".upgrade-pending");
  const proof = ".upgrade-proof-v2.json";
  if (existsSync(dest)) {
    regular(dest, true);
    if (existsSync(source) && !existsSync(pending) && !existsSync(join(dest, ".upgraded-v1"))) {
      throw Error("Both gateway data directories exist. Back them up and resolve the conflict before migration.");
    }
  }
  if (!existsSync(dest)) {
    if (!existsSync(source)) return;
    regular(source, true);
    if (lstatSync(archive, { throwIfNoEntry: false }) || existsSync(join(source, ".import-rollback.json")) ||
        existsSync(join(source, "dispatch-project", ".pool-pending"))) {
      throw Error("Finish the previous recovery before upgrading");
    }
    const fingerprint = revision(source);
    const recovery = snapshots(appData, userData);
    const stage = mkdtempSync(join(home, ".gateway-upgrade-"));
    try {
      for (const name of allowed) {
        const file = join(source, name);
        if (existsSync(file)) copy(file, join(stage, name));
      }
      for (const [name, filter] of directories) copyFiles(source, stage, name, filter);
      const prefsFile = join(stage, "desktop-prefs.json");
      if (existsSync(prefsFile)) {
        const prefs = JSON.parse(readFileSync(prefsFile, "utf8"));
        delete prefs.startPage;
        delete prefs.dispatchAPI;
        delete prefs.dispatchClaude;
        const clients = join(source, "dispatch-clients.json");
        if (existsSync(clients)) {
          regular(clients);
          const mode = JSON.parse(readFileSync(clients, "utf8")).clients?.antigravity?.mode;
          if (mode === "dispatch" || mode === "pending") prefs.autoTakeoverOnLaunch = false;
        }
        writeFileSync(prefsFile, JSON.stringify(prefs, null, 2) + "\n");
      }
      const hashes = {target: revision(stage), snapshots: recovery.digest};
      writeFileSync(join(stage, proof), JSON.stringify(hashes), { flag: "wx", mode: 0o600, flush: true });
      writeFileSync(join(stage, ".upgrade-pending"), fingerprint, { flag: "wx", mode: 0o600, flush: true });
      renameSync(stage, dest);
    } finally { rmSync(stage, { recursive: true, force: true }); }
  }
  // 1.0 already migrated gateway data. A later maintenance release must not
  // replay old snapshots, undo user edits or re-enable login items.
  const check = join(dest, proof);
  const hasProof = !!lstatSync(check, { throwIfNoEntry: false });
  if (!existsSync(pending)) {
    const marker = join(dest, ".upgraded-v1");
    if (!optionalFile(marker) || existsSync(join(dest, retirementMarker)) || existsSync(source) || !existsSync(archive)) return;
    try {
      if (matchesSource(archive, readFileSync(marker, "utf8"), hasProof)) retireIntegrations(home, archive, dest, userData);
    } catch { console.warn("Could not verify the legacy archive. Gateway settings were preserved."); }
    return;
  }
  regular(dest, true);
  regular(pending);
  const fingerprint = readFileSync(pending, "utf8");
  const recovery = snapshots(appData, userData);
  // First-generation pending upgrades have a source hash only.
  if (hasProof) {
    regular(check);
    const expected = JSON.parse(readFileSync(check, "utf8"));
    if (expected.target !== revision(dest) || expected.snapshots !== recovery.digest) {
      throw Error("Pending gateway or client recovery data changed");
    }
  }
  if (existsSync(source) && existsSync(archive)) throw Error("Conflicting legacy directories");
  if (!lstatSync(archive, { throwIfNoEntry: false })) {
    if (!matchesSource(source, fingerprint, hasProof)) throw Error("Legacy gateway changed. Start from a fresh copy.");
    renameSync(source, archive);
  }
  if (!matchesSource(archive, fingerprint, hasProof)) throw Error("Legacy gateway changed during migration");
  migrateSnapshots(userData, recovery);
  retireIntegrations(home, archive, dest, userData);
  renameSync(pending, join(dest, ".upgraded-v1"));
}

export async function migrateGateway(dataDir: string, appData: string, userData: string, port: number) {
  // Sandboxes, development fixtures and explicit custom data roots must never touch the real home.
  if (dataDir !== join(homedir(), ".dispatch") || process.env.DISPATCH_CONFIG_PATH ||
      process.env.DISPATCH_DATA_DIR) return;
  if (existsSync(join(dataDir, ".upgraded-v1"))) {
    if (!existsSync(join(dataDir, retirementMarker))) upgradeGateway(homedir(), appData, userData);
    return;
  }
  if (!existsSync(join(homedir(), previous)) && !existsSync(join(dataDir, ".upgrade-pending"))) return;
  // Do not move credentials away from a running gateway, even on a custom launch port.
  const { createServer } = await import("node:net");
  const ports = new Set([18765, port]);
  const manifest = join(homedir(), previous, "dispatch-personal-key.json");
  if (optionalFile(manifest)) {
    const endpoint = JSON.parse(readFileSync(manifest, "utf8")).endpoint;
    const value = /^http:\/\/127\.0\.0\.1:(\d+)\//.exec(endpoint);
    if (value) ports.add(Number(value[1]));
  }
  for (const check of ports) {
    await new Promise<void>((done, fail) => {
      const listener = createServer();
      listener.once("error", fail);
      listener.listen(check, "127.0.0.1", () => listener.close(() => done()));
    });
  }
  upgradeGateway(homedir(), appData, userData);
  return existsSync(join(dataDir, ".upgraded-v1"));
}

// A launch configuration from the former app must not turn a sandbox into a real takeover.
export function legacyLaunchConflict(env: NodeJS.ProcessEnv) {
  return ["DATA_DIR", "CONFIG_PATH", "PORT", "UI_DEV_URL", "ADMIN_TOKEN"].some(
    key => env["MIRAGE_" + key] && !env["DISPATCH_" + key]);
}
