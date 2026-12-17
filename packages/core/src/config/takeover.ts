import { BridgeJournal, TakeoverConflict, bridgeDocument, patchBridge, restorable, type BridgeSession } from "./bridge-session.js";
export { TakeoverConflict } from "./bridge-session.js";
import { isDeepStrictEqual } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DEFAULT_DATA_DIR, validateRoutes } from "../router/store.js";
import { expandSlotToAntigravityModels } from "../sanitizer/index.js";
import type { ConfigBackupEntry, RoutesConfig, TakeoverStateReport } from "../types.js";
import { atomicWrite, isMissing, object } from "./atomic.js";
import { matchesToken } from "./access.js";

const BASELINE = "baseline-original.json";
const ABSENT = "config-absent";
const BACKUP_PATTERN = /^\d{4}-\d{2}-\d{2}T[\d.-]+Z-([a-f0-9]{64})-[a-f0-9-]{36}\.json$/;
const PROTECTED_CONFIG = join(homedir(), ".gemini", "config", "config.json");

export interface ConfigTakeoverOptions {
  configPath?: string;
  dataDir?: string;
  ccSwitchLiveStatePath?: string;
  bridgeUrl: string;
  catalog?: (routes: RoutesConfig) => RoutesConfig["slots"];
  onConfigChanged?: () => void;
  beforeBridgeOff?: () => void;
}

function readOptional(path: string): string | undefined {
  try { return readFileSync(path, "utf8"); }
  catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function child(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? object(value) : {};
}

function gatewayView(gateway: Record<string, unknown>) {
  let url: string | undefined;
  if (typeof gateway.url === "string") {
    try {
      const parsed = new URL(gateway.url);
      url = parsed.origin + parsed.pathname.replace(/\/+$/, "");
    } catch {
      // Invalid external URL.
    }
  }
  return {
    url,
    enabled: gateway.enabled === true,
    wireProtocol: typeof gateway.wireProtocol === "string" ? gateway.wireProtocol : undefined,
  };
}


export class ConfigTakeoverManager {
  readonly configPath?: string;
  readonly dataDir: string;
  private readonly ccSwitchLiveStatePath: string;
  private bridgeUrl: string;

  private readonly catalog?: ConfigTakeoverOptions["catalog"];
  private readonly beforeBridgeOff?: () => void;
  private readonly onConfigChanged?: () => void;
  private reportChange(before?: string, after?: string) {
    if (!this.onConfigChanged || before === after) return;
    if (before !== undefined && after !== undefined) {
      try {
        if (isDeepStrictEqual(JSON.parse(before), JSON.parse(after))) return;
      } catch { /* A valid backup can replace malformed JSON. */ }
    }
    this.onConfigChanged();
  }

  constructor(options: ConfigTakeoverOptions) {
    this.catalog = options.catalog;
    this.beforeBridgeOff = options.beforeBridgeOff;
    this.onConfigChanged = options.onConfigChanged;
    this.configPath = options.configPath === undefined ? undefined : resolve(options.configPath);
    this.dataDir = options.dataDir ?? DEFAULT_DATA_DIR;
    this.ccSwitchLiveStatePath = options.ccSwitchLiveStatePath ?? join(homedir(), ".cc-switch", "live-state.json");
    this.bridgeUrl = options.bridgeUrl.replace(/\/+$/, "");
  }

  private journal() { return new BridgeJournal(this.dataDir, this.configForWrite()); }

  private isLocal(config: Record<string,unknown>) {
    const gw=gatewayView(child(config.gateway));
    return gw.enabled && gw.url===this.bridgeUrl && gw.wireProtocol==="genai";
  }

  private connectionBefore(session?: BridgeSession) {
    const original = this.readSnapshot("previous", session?.original);
    if (this.isLocal(this.parseConfig(original))) throw new TakeoverConflict();
    return original;
  }

  setBridgeUrl(url: string): void { this.bridgeUrl = url.replace(/\/+$/, ""); }

  status(): TakeoverStateReport {
    const raw = this.readConfig();
    const hash = raw === undefined ? undefined : sha256(raw);
    let configInvalid = false;
    let gateway: ReturnType<typeof gatewayView> = { url: undefined, enabled: false, wireProtocol: undefined };
    if (raw !== undefined) {
      try { gateway = gatewayView(child(this.parseConfig(raw).gateway)); } catch { configInvalid = true; }
    }
    let session: BridgeSession | undefined;
    let needsReview = false;
    if (this.configPath) {
      try { session = this.journal().session(raw); } catch { needsReview = true; }
    }
    const managedHash = readOptional(this.statePath)?.trim();
    const ccSwitch = readOptional(this.ccSwitchLiveStatePath);
    let ccSwitchAgyMode: string | undefined;
    if (ccSwitch !== undefined) {
      try {
        const mode = child(child(object(JSON.parse(ccSwitch)).apps).agy).mode;
        if (typeof mode === "string") ccSwitchAgyMode = mode;
      } catch { /* Detection is read-only, even when live-state is malformed. */ }
    }
    const pointedAtBridge = gateway.enabled && gateway.url === this.bridgeUrl && gateway.wireProtocol === "genai";
    const unownedBridge = pointedAtBridge && (!managedHash || needsReview);
    const status = needsReview || unownedBridge || (session && session.written !== managedHash) ? "external_drift"
      : managedHash ? (hash === managedHash && pointedAtBridge ? "bridged" : "external_drift")
      : raw === undefined ? "missing" : "unmanaged";
    let preserve = false;
    if (status === "external_drift" && session && raw && !needsReview && session.written === managedHash) {
      try { preserve = restorable(session,this.parseConfig(raw),this.parseConfig(this.connectionBefore(session))); }
      catch { /* Ambiguous ownership or a missing snapshot requires manual review. */ }
    }
    return {
      ...(unownedBridge && {unownedBridge:true}),
      ...(preserve && {canRestorePreservingEdits:true}),
      ...(session?.keepExternal && {preserveOnRestore:true}),
      status, configPath: this.configPath ?? "", configExists: raw !== undefined,
      configInvalid, gatewayEnabled: gateway.enabled, currentSha256: hash, currentGatewayUrl: gateway.url, currentWireProtocol: gateway.wireProtocol,
      bridgeUrl: this.bridgeUrl, ccSwitchDetected: ccSwitch !== undefined, ccSwitchAgyMode,
      backups: this.backups(),
    };
  }

  // A previously managed client must stop using its old key after restore.
  // Never-managed standalone bridges have no journal or previous connection.
  allowsBridge(token: string): boolean {
    if (!this.configPath) return true;
    try {
      if (readOptional(join(this.backupDir, "previous.ref")) === undefined &&
          readOptional(this.statePath) === undefined) return true;
      const current = this.parseConfig(this.readConfig());
      const live = child(child(current.gateway).customHeaders)["x-agy-bridge-token"];
      return this.isLocal(current) && typeof live === "string" && matchesToken(live, token);
    } catch { return false; }
  }

  // Migrate only an intact configuration written by this installation.
  previousBridgeKey(): string | undefined {
    const hash = readOptional(this.statePath)?.trim();
    if (!hash) return;
    const raw = this.readConfig();
    if (!raw || sha256(raw) !== hash) return;
    const gateway = child(this.parseConfig(raw).gateway);
    const token = child(gateway.customHeaders)["x-agy-bridge-token"];
    return gateway.url === this.bridgeUrl && typeof token === "string" ? token : undefined;
  }

  matchesModels(routes: RoutesConfig) {
    try {
      const current = this.parseConfig(this.readConfig());
      return JSON.stringify(current.models)===JSON.stringify(this.bridgedConfig(current,routes,"").models);
    } catch { return false; }
  }

  getStatus(): TakeoverStateReport { return this.status(); }

  previewTakeoverDiff(routes: RoutesConfig, bridgeToken = "", source?: string) {
    const current = this.parseConfig(this.readConfig());
    const previousModels = child(current.models);
    const list = Array.isArray(previousModels.list) ? previousModels.list : [];
    const before = {
      gateway: gatewayView(child(current.gateway)),
      models: {
        defaultModelId: previousModels.defaultModelId,
        modelIds: list.map(entry => child(entry).modelId).filter(id => typeof id === "string"),
      },
    };
    if (source) {
      const raw = source === "previous" ? this.connectionBefore(this.journal().session(this.readConfig())) : this.readSnapshot(source);
      const snap = this.parseConfig(raw);
      const snapModels = child(snap.models);
      const snapList = Array.isArray(snapModels.list) ? snapModels.list : [];
      return {
        before,
        after: {
          configExists: raw !== undefined,
          gateway: gatewayView(child(snap.gateway)),
          models: {
            defaultModelId: snapModels.defaultModelId,
            modelIds: snapList.map(entry => child(entry).modelId).filter(id => typeof id === "string"),
          },
        },
      };
    }
    const next = this.bridgedConfig(current, routes, bridgeToken);
    return {
      before,
      after: { gateway: gatewayView(next.gateway), models: next.models },
    };
  }

  takeover(routes: RoutesConfig, bridgeToken: string, expected?: string): TakeoverStateReport {
    return this.applyBridge(routes,bridgeToken,false,expected);
  }

  syncBridgedModels(routes: RoutesConfig, bridgeToken: string): TakeoverStateReport | undefined {
    if (!this.configPath) return;
    const report = this.status();
    if (report.status !== "bridged") return;
    return this.applyBridge(routes,bridgeToken,true,report.currentSha256);
  }

  private applyBridge(routes: RoutesConfig, bridgeToken: string, sync: boolean, expected?: string) {
    const path = this.configForWrite();
    const raw = this.readConfig();
    const current = this.parseConfig(raw);
    const stamp = raw === undefined ? "missing" : sha256(raw);
    if (expected !== undefined && stamp !== expected) throw new TakeoverConflict();
    const journal = this.journal();
    const session = journal.session(raw);
    const marker = readOptional(this.statePath)?.trim();
    if ((session && marker !== session.written) || (!marker && this.isLocal(current)) ||
        (marker && raw === undefined) || (sync && (stamp !== marker || !this.isLocal(current)))) throw new TakeoverConflict();
    // Old versions saved a pointer but no field hashes. Only a known, non-Dispatch
    // original can be adopted, and external changes must survive the migration.
    const legacyRef = marker && !session ? readOptional(join(this.backupDir, "previous.ref")) : undefined;
    if (marker && !session && !legacyRef) throw new TakeoverConflict();
    if (marker) this.connectionBefore(session);
    const mode = session?.mode ?? (marker || raw === undefined ? 0o600 : lstatSync(path).mode & 0o777);
    const next = patchBridge(raw, this.bridgedConfig(current, routes, bridgeToken));
    if (sync && raw === next) return this.status();
    this.saveBaseline(raw ?? "{}\n");
    const snapshot = raw === undefined ? ABSENT : sync ? undefined : this.backup(raw);
    const original = session?.original ?? legacyRef ?? snapshot;
    if (!original) throw new TakeoverConflict();
    const keepExternal = !!session?.keepExternal || (!!marker && stamp !== marker);
    journal.publish(raw, next, journal.next(next, original, mode, keepExternal), () => {
      if (this.readConfig() !== raw) throw new TakeoverConflict();
    });
    this.reportChange(raw, next);
    return this.status();
  }

  restore(source: string, expected?: string): TakeoverStateReport {
    this.configForWrite();
    const current = this.readConfig();
    const stamp = current === undefined ? "missing" : sha256(current);
    if (expected !== undefined && expected !== stamp) throw new TakeoverConflict();
    const journal = this.journal();
    const session = journal.session(current);
    const marker = readOptional(this.statePath)?.trim();
    const off = source === "previous" || source === "preserve";
    let restored: string | undefined;
    if (source === "official") {
      restored = patchBridge(current, {});
    } else if (off) {
      if (source === "previous" && !marker && current === undefined && this.readSnapshot("previous") === undefined) return this.status();
      if (!marker || current === undefined || (session && session.written !== marker)) throw new TakeoverConflict();
      const original = this.connectionBefore(session);
      if (source === "preserve" || session?.keepExternal) {
        if (!session || (source === "preserve" ? !expected : marker !== stamp)) throw new TakeoverConflict();
        const before = this.parseConfig(original);
        if (!restorable(session, this.parseConfig(current), before)) throw new TakeoverConflict();
        restored = patchBridge(current, before);
      } else {
        if (stamp !== marker) throw new TakeoverConflict();
        restored = original;
      }
    } else {
      restored = this.readSnapshot(source);
      this.parseConfig(restored);
    }
    if (current !== undefined) this.backup(current);
    // Disable auto-bridge only after validating the user's chosen restore
    // point. A stale confirmation must leave the launch preference alone.
    if (off) this.beforeBridgeOff?.();
    // An explicit historical snapshot may itself reference this bridge. Do
    // not turn that into an owned connection with a fabricated restore point.
    journal.publish(current, restored, null, () => {
      if (this.readConfig() !== current) throw new TakeoverConflict();
    }, off ? session?.mode : undefined);
    this.reportChange(current, restored);
    return this.status();
  }

  private readSnapshot(source: string, original?: string): string | undefined {
    let filename = source === "baseline" ? BASELINE : source;
    if (source === "previous") {
      const ref = original ?? readOptional(join(this.backupDir, "previous.ref"));
      // Older builds explicitly wrote BASELINE only when no file existed.
      // An installation with no session reference still uses the legacy fallback.
      if (ref === ABSENT || ref === BASELINE) return;
      filename = ref ?? BASELINE;
    }
    const match = BACKUP_PATTERN.exec(filename);
    if (filename !== BASELINE && !match) throw new Error("Invalid backup filename");
    const backupPath = join(this.backupDir, filename);
    if (!lstatSync(backupPath).isFile()) throw new Error("Invalid backup file");
    const raw = readFileSync(backupPath, "utf8");
    if (match && sha256(raw) !== match[1]) throw new Error("Backup checksum mismatch");
    return raw;
  }

  private get backupDir() { return join(this.dataDir, "backups"); }
  private get statePath() { return join(this.dataDir, "takeover.sha256"); }

  private configForWrite(): string {
    if (!this.configPath) throw new Error("Set an explicit isolated config path");
    const allowReal = process.env.DISPATCH_ALLOW_REAL_CONFIG === "1";
    if (!allowReal && this.configPath === PROTECTED_CONFIG) throw new Error("The real Antigravity config is protected");
    const parent = dirname(this.configPath);
    let existing = parent;
    let canonical: string;
    for (;;) {
      try { canonical = realpathSync(existing); break; }
      catch (error) {
        if (!isMissing(error) || dirname(existing) === existing) throw error;
        existing = dirname(existing);
      }
    }
    if (!allowReal && resolve(canonical, this.configPath.slice(existing.length).replace(/^\//, "")) === PROTECTED_CONFIG) {
      throw new Error("The real Antigravity config is protected");
    }
    return this.configPath;
  }

  private readConfig(): string | undefined {
    if (!this.configPath) return undefined;
    const path = this.configForWrite();
    try {
      const file = lstatSync(path);
      if (!file.isFile() || file.nlink > 1) throw new Error("Config must be a regular file without aliases");
      const bytes = readFileSync(path);
      const text = bytes.toString("utf8");
      if (!bytes.equals(Buffer.from(text))) throw new Error("Config must be UTF-8");
      return text;
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  }

  private parseConfig(raw: string | undefined): Record<string, unknown> {
    return bridgeDocument(raw);
  }

  private bridgedConfig(current: Record<string, unknown>, routes: RoutesConfig, token: string) {
    const config = validateRoutes(routes);
    const defaultSlot = config.slots.find(s => s.slotId === config.defaultSlotId) ?? config.slots[0];
    let defaultModelId = config.defaultSlotId;
    if (defaultSlot?.effortVariants?.length) {
      const preferred = defaultSlot.effortVariants.find(v => v.effort === defaultSlot.defaultEffort)
        ?? defaultSlot.effortVariants.find(v => v.effort === "medium") ?? defaultSlot.effortVariants[0]!;
      defaultModelId = `${defaultSlot.slotId}@effort-${preferred.effort}`;
    }
    return {
      ...current,
      gateway: {
        enabled: true, wireProtocol: "genai", url: this.bridgeUrl, apiKey: "",
        customHeaders: { "x-agy-bridge-token": token },
      },
      models: {
        defaultModelId,
        list: (this.catalog?.(config) ?? config.slots).flatMap(expandSlotToAntigravityModels),
      },
    };
  }

  private saveBaseline(raw: string): void {
    try { atomicWrite(join(this.backupDir, BASELINE), raw, true); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }

  private backup(raw: string): string {
    const filename = new Date().toISOString().replace(/:/g, "-") + "-" + sha256(raw) + "-" + randomUUID() + ".json";
    atomicWrite(join(this.backupDir, filename), raw, true);
    return filename;
  }

  private summarizeConfig(raw: string): ConfigBackupEntry["summary"] {
    try {
      const parsed = this.parseConfig(raw);
      const gw = gatewayView(child(parsed.gateway));
      const models = child(parsed.models);
      const modelCount = Array.isArray(models.list) ? models.list.length : 0;
      const mode: "official" | "bridged" | "external" = !gw.enabled
        ? "official"
        : gw.url === this.bridgeUrl && gw.wireProtocol === "genai"
          ? "bridged"
          : "external";
      return { mode, modelCount, ...(gw.url ? { gatewayUrl: gw.url } : {}) };
    } catch {
      return undefined;
    }
  }

  private backups(): ConfigBackupEntry[] {
    try {
      return readdirSync(this.backupDir, { withFileTypes: true }).flatMap(entry => {
        const isBaseline = entry.name === BASELINE;
        const match = BACKUP_PATTERN.exec(entry.name);
        if (!entry.isFile() || (!isBaseline && !match)) return [];
        const path = join(this.backupDir, entry.name);
        const raw = readFileSync(path, "utf8");
        return [{
          filename: entry.name, path, isBaseline,
          createdAt: statSync(path).mtime.toISOString(),
          sha256: match?.[1] ?? sha256(raw),
          summary: this.summarizeConfig(raw),
        }];
      }).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
  }
}
