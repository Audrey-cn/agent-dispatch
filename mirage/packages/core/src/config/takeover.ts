import { isDeepStrictEqual } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DEFAULT_DATA_DIR, validateRoutes } from "../router/store.js";
import { expandSlotToAntigravityModels } from "../sanitizer/index.js";
import type { ConfigBackupEntry, RoutesConfig, TakeoverStateReport } from "../types.js";
import { atomicWrite, isMissing, jsonText, object } from "./atomic.js";

const BASELINE = "baseline-original.json";
const ABSENT = "config-absent";
const BACKUP_PATTERN = /^\d{4}-\d{2}-\d{2}T[\d.-]+Z-([a-f0-9]{64})-[a-f0-9-]{36}\.json$/;
const PROTECTED_CONFIG = join(homedir(), ".gemini", "config", "config.json");

export interface ConfigTakeoverOptions {
  configPath?: string;
  dataDir?: string;
  ccSwitchLiveStatePath?: string;
  bridgeUrl: string;
  onConfigChanged?: () => void;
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

export class TakeoverConflict extends Error {
  constructor() { super("External configuration changed"); }
}

export class ConfigTakeoverManager {
  readonly configPath?: string;
  readonly dataDir: string;
  private readonly ccSwitchLiveStatePath: string;
  private bridgeUrl: string;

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
    this.onConfigChanged = options.onConfigChanged;
    this.configPath = options.configPath === undefined ? undefined : resolve(options.configPath);
    this.dataDir = options.dataDir ?? DEFAULT_DATA_DIR;
    this.ccSwitchLiveStatePath = options.ccSwitchLiveStatePath ?? join(homedir(), ".cc-switch", "live-state.json");
    this.bridgeUrl = options.bridgeUrl.replace(/\/+$/, "");
  }

  setBridgeUrl(url: string): void { this.bridgeUrl = url.replace(/\/+$/, ""); }

  status(): TakeoverStateReport {
    const raw = this.readConfig();
    const hash = raw === undefined ? undefined : sha256(raw);
    let configInvalid = false;
    let gateway: ReturnType<typeof gatewayView> = { url: undefined, enabled: false, wireProtocol: undefined };
    if (raw !== undefined) {
      try { gateway = gatewayView(child(object(JSON.parse(raw)).gateway)); } catch { configInvalid = true; }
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
    const status = raw === undefined ? "missing"
      : managedHash ? (hash === managedHash && pointedAtBridge ? "bridged" : "external_drift")
      : pointedAtBridge ? "bridged" : "unmanaged";
    return {
      status, configPath: this.configPath ?? "", configExists: raw !== undefined,
      configInvalid, gatewayEnabled: gateway.enabled, currentSha256: hash, currentGatewayUrl: gateway.url, currentWireProtocol: gateway.wireProtocol,
      bridgeUrl: this.bridgeUrl, ccSwitchDetected: ccSwitch !== undefined, ccSwitchAgyMode,
      backups: this.backups(),
    };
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
      const raw = this.readSnapshot(source);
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

  takeover(routes: RoutesConfig, bridgeToken: string): TakeoverStateReport {
    const path = this.configForWrite();
    const raw = this.readConfig();
    const next = jsonText(this.bridgedConfig(this.parseConfig(raw), routes, bridgeToken));
    this.saveBaseline(raw ?? "{}\n");
    // A missing file is a session-specific state, even when a baseline
    // containing settings from an earlier session still exists.
    const previous = raw === undefined ? ABSENT : this.backup(raw);
    if (this.status().status !== "bridged") {
      atomicWrite(join(this.backupDir, "previous.ref"), previous);
    }
    // Do not replace a file created by the client while preparing the
    // missing-file snapshot. Its contents were never captured by Mirage.
    atomicWrite(path, next, raw === undefined);
    atomicWrite(this.statePath, sha256(next) + "\n");
    this.reportChange(raw, next);
    return this.status();
  }

  /**
   * Silently refreshes models.list[] & defaultModelId in config.json when already bridged,
   * without generating noisy backup files on every route edit.
   */
  syncBridgedModels(routes: RoutesConfig, bridgeToken: string): TakeoverStateReport | undefined {
    if (!this.configPath) return undefined;
    const report = this.status();
    if (report.status !== "bridged") return undefined;
    const path = this.configForWrite();
    const raw = this.readConfig();
    const current = this.parseConfig(raw);
    const next = jsonText(this.bridgedConfig(current, routes, bridgeToken));
    if (next === raw) return report;
    atomicWrite(path, next);
    try { atomicWrite(this.statePath, sha256(next) + "\n"); }
    catch (error) { if (raw !== undefined) atomicWrite(path, raw); throw error; }
    this.reportChange(raw, next);
    return this.status();
  }

  restore(source: string, expected?: string): TakeoverStateReport {
    const path = this.configForWrite();
    const current = this.readConfig();
    if (expected !== undefined && expected !== (current === undefined ? "missing" : sha256(current))) {
      throw new TakeoverConflict();
    }
    const unchanged = () => {
      if (this.readConfig() !== current) throw new TakeoverConflict();
    };
    let restored: string | undefined;
    if (source === "official") {
      const config = this.parseConfig(current);
      delete config.gateway;
      delete config.models;
      restored = jsonText(config);
    } else {
      restored = this.readSnapshot(source);
      this.parseConfig(restored);
    }
    if (restored === undefined) {
      // Only remove an intact file created by this takeover. A stale reference
      // must never allow a subsequent user-created file to be removed.
      if (current !== undefined) {
        if (readOptional(this.statePath)?.trim() !== sha256(current)) throw new TakeoverConflict();
        this.backup(current);
        unchanged();
        unlinkSync(path);
      }
      rmSync(this.statePath, { force: true });
      this.reportChange(current, undefined);
      return this.status();
    }
    if (source === "previous") {
      const expected = readOptional(this.statePath)?.trim();
      if (expected && (current === undefined || sha256(current) !== expected)) {
        throw new TakeoverConflict();
      }
    }
    if (current !== undefined) this.backup(current);
    // Opening the dialog does not lock Antigravity. Check again after the
    // backup and temporary write, immediately before publishing the restore.
    atomicWrite(path, restored, current === undefined, unchanged);
    const gateway = gatewayView(child(this.parseConfig(restored).gateway));
    if (gateway.enabled && gateway.url === this.bridgeUrl && gateway.wireProtocol === "genai") {
      atomicWrite(this.statePath, sha256(restored) + "\n");
    } else {
      rmSync(this.statePath, { force: true });
    }
    this.reportChange(current, restored);
    return this.status();
  }

  private readSnapshot(source: string): string | undefined {
    let filename = source === "baseline" ? BASELINE : source;
    if (source === "previous") {
      const ref = readOptional(join(this.backupDir, "previous.ref"));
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
    const allowReal = process.env.MIRAGE_ALLOW_REAL_CONFIG === "1";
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
      return readFileSync(path, "utf8");
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  }

  private parseConfig(raw: string | undefined): Record<string, unknown> {
    return raw === undefined ? {} : object(JSON.parse(raw));
  }

  private bridgedConfig(current: Record<string, unknown>, routes: RoutesConfig, token: string) {
    const config = validateRoutes(routes);
    const defaultSlot = config.slots.find(s => s.slotId === config.defaultSlotId) ?? config.slots[0];
    let defaultModelId = config.defaultSlotId;
    if (defaultSlot?.effortVariants?.length) {
      const preferred = defaultSlot.effortVariants.find(v => v.effort === "medium") ?? defaultSlot.effortVariants[0]!;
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
        list: config.slots.flatMap(expandSlotToAntigravityModels),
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
