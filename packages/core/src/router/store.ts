import { importRevision } from "./revision.js";
import { providerReferences, ProviderInUse, type ProviderBindings } from "./provider-references.js";
import { isDeepStrictEqual } from "node:util";
import { differentPlans } from "./provider-presets.js";
import { enrolledHints } from "./model-defaults.js";
import { automaticContext, automaticOutput } from "./group-context.js";
import { parseModelEffort } from "../sanitizer/effort.js";
import { rmSync, mkdirSync, readFileSync, statSync, watch, type FSWatcher } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { atomicWrite, isMissing, jsonText, object } from "../config/atomic.js";
import {
  DEFAULT_SANITIZER_FLAGS, type ModelSlot, type MaskedUpstreamProfile, type RoutesConfig, type UpstreamProtocol, type UpstreamsConfig, type UpstreamProfile,
} from "../types.js";

export interface BridgeStoreOptions {
  providerBindings?: () => ProviderBindings;
  beforeChange?: (kind:"routes"|"upstreams"|"import")=>void;
  afterChange?: (before:UpstreamsConfig,after:UpstreamsConfig)=>void;
  dataDir?: string; watch?: boolean; syncRoutes?: (routes: RoutesConfig) => void }
export const DEFAULT_DATA_DIR = join(homedir(), ".dispatch");
const MASK = "********";

export function maskApiKey(apiKey: string): string {
  return apiKey ? MASK : "";
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function positiveNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function isUpstreamProtocol(value: unknown): value is UpstreamProtocol {
  return value === "openai" || value === "openai-responses" || value === "anthropic" || value === "google-native";
}

function validateRouteTarget(value: unknown): void {
  const target = object(value);
  if (!nonempty(target.upstreamId) || typeof target.model !== "string" ||
      (target.maxOutputTokensCap !== undefined && !positiveNumber(target.maxOutputTokensCap))) {
    throw new Error("Invalid route target");
  }
}

export function validateRoutes(value: unknown, legacyIds = new Set<string>()): RoutesConfig {
  const config = object(value);
  if (config.version !== 1 || !Array.isArray(config.slots) || typeof config.defaultSlotId !== "string") {
    throw new Error("Invalid routes configuration");
  }
  if (config.fallbacks !== undefined) {
    for (const [role, target] of Object.entries(object(config.fallbacks))) {
      if (role !== "vision" && role !== "failure") throw new Error("Invalid fallback role");
      if (target === undefined) continue;
      validateRouteTarget(target);
      const model = object(target).model;
      if (!nonempty(model) || model !== model.trim() || parseModelEffort(model).effort) {
        throw new Error("Specify a concrete fallback model");
      }
    }
  }
  const ids = new Set<string>();
  for (const entry of config.slots) {
    const slot = object(entry);
    if (!nonempty(slot.slotId) || ids.has(slot.slotId) || !nonempty(slot.displayName) ||
        !positiveNumber(slot.maxTokens) || !positiveNumber(slot.maxOutputTokens) ||
        !Number.isSafeInteger(2 * slot.maxOutputTokens) || typeof slot.supportsImages !== "boolean" ||
        !Array.isArray(slot.targets)) throw new Error("Invalid model slot");
    // Both @high and @effort-high are parsed before the router selects a slot.
    if (parseModelEffort(slot.slotId).effort && !legacyIds.has(slot.slotId)) {
      throw new Error("Reserved thinking effort suffix in slot ID");
    }
    ids.add(slot.slotId);
    if (slot.effortVariants !== undefined) {
      if (!Array.isArray(slot.effortVariants)) throw new Error("Invalid effort variants");
      const efforts = new Set<unknown>();
      for (const variant of slot.effortVariants) {
        const { effort } = object(variant);
        if (typeof effort !== "string" || !["low", "medium", "high", "xhigh", "max"].includes(effort) ||
            efforts.has(effort)) throw new Error("Invalid effort variant");
        efforts.add(effort);
      }
    }
    if (slot.defaultEffort !== undefined &&
        (!Array.isArray(slot.effortVariants) || !slot.effortVariants.some(v => v.effort === slot.defaultEffort)))
      throw new Error("Default effort must reference a configured variant");
    for (const target of slot.targets) validateRouteTarget(target);
    if (slot.visionFallback !== undefined) {
      validateRouteTarget(slot.visionFallback);
      if (!nonempty(object(slot.visionFallback).model)) throw new Error("Specify a vision fallback model");
      if (slot.kind === "orchestrator" || (slot.synergy && object(slot.synergy).enabled)) {
        throw new Error("Use a vision role for orchestrator slots");
      }
    }
    if (slot.nameMode !== undefined && slot.nameMode !== "custom") throw new Error("Invalid model name mode");
    for (const inherit of [slot.inheritVision, slot.inheritFailure]) {
      if (inherit !== undefined && typeof inherit !== "boolean") throw new Error("Invalid fallback mode");
    }
    if (slot.autoContext !== undefined && typeof slot.autoContext !== "boolean") throw new Error("Invalid context mode");
    if (slot.kind !== undefined && slot.kind !== "slot" && slot.kind !== "orchestrator") {
      throw new Error("Invalid slot kind");
    }
    if (slot.synergy !== undefined) {
      const synergy = object(slot.synergy);
      if (typeof synergy.enabled !== "boolean") throw new Error("Invalid slot synergy");
      if (synergy.executorTarget !== undefined) validateRouteTarget(synergy.executorTarget);
      if (synergy.visionTarget !== undefined) validateRouteTarget(synergy.visionTarget);
      if (synergy.visionScope !== undefined && synergy.visionScope !== "latest" && synergy.visionScope !== "any") {
        throw new Error("Invalid synergy visionScope");
      }
      if (synergy.auxiliaryRoles !== undefined) {
        if (!Array.isArray(synergy.auxiliaryRoles)) throw new Error("Invalid auxiliary roles");
        const roleIds = new Set<string>();
        for (const entry of synergy.auxiliaryRoles) {
          const role = object(entry);
          if (!nonempty(role.id) || roleIds.has(role.id) ||
              (role.kind !== "executor" && role.kind !== "vision" && role.kind !== "frontend" && role.kind !== "custom") ||
              (role.label !== undefined && typeof role.label !== "string") ||
              (role.matchKeywords !== undefined && (!Array.isArray(role.matchKeywords) || !role.matchKeywords.every(nonempty))) ||
              (role.visionScope !== undefined && role.visionScope !== "latest" && role.visionScope !== "any") ||
              (role.visionMode !== undefined && role.visionMode !== "route" && role.visionMode !== "relay")) {
            throw new Error("Invalid auxiliary role");
          }
          validateRouteTarget(role.target);
          roleIds.add(role.id);
        }
      }
    }
  }
  if (ids.size ? !ids.has(config.defaultSlotId) : config.defaultSlotId !== "") throw new Error("Unknown default slot");
  return config as unknown as RoutesConfig;
}

export function validateUpstreamUrl(value: unknown): URL {
  if (!nonempty(value)) throw new Error("Invalid upstream URL");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Invalid upstream URL");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error("Invalid upstream URL");
  }
  return url;
}

export function maskedUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  return url.search ? baseUrl.split("?")[0] + "?" + MASK : baseUrl;
}

export function isPlaceholder(value: string): boolean {
  return /\*{4,}|•{4,}|(?:%2a){4,}|(?:%e2%80%a2){4,}/i.test(value) ||
    /^(?:replace-with-local-key|<local_key>|dispatch-local|your[_-]api[_-]key|\{(?:env|file):[^}]+\}|\$\{[^}]+\})$/i.test(value.trim());
}

export function isLoopbackService(url: URL): boolean {
  return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

export function validateUpstreams(value: unknown, previous?: UpstreamsConfig, importing = false): UpstreamsConfig {
  const config = object(value);
  if (config.version !== 1 || !Array.isArray(config.upstreams)) throw new Error("Invalid upstreams configuration");
  const ids = new Set<string>();
  const upstreams = config.upstreams.map(entry => {
    const profile = object(entry);
    if (!nonempty(profile.id) || ids.has(profile.id) || !nonempty(profile.name) ||
        !isUpstreamProtocol(profile.protocol) ||
        typeof profile.enabled !== "boolean") throw new Error("Invalid upstream profile");
    ids.add(profile.id);
    const old = previous?.upstreams.find(upstream => upstream.id === profile.id);
    let baseUrl = old && profile.baseUrl === maskedUrl(old.baseUrl) ? old.baseUrl : profile.baseUrl;
    const parsedNewUrl = validateUpstreamUrl(baseUrl);
    const missing = new Set<string>();
    const required = new Set(old?.repair ?? []);
    if (profile.repair !== undefined) {
      if (!Array.isArray(profile.repair)) throw new Error("Invalid credential repair list");
      for (const field of profile.repair) {
        if (typeof field !== "string" || !/^(apiKey|query|header:.+)$/.test(field)) throw new Error("Invalid credential field");
        if (field.startsWith("header:")) new Headers([[field.slice(7), ""]]);
        required.add(field);
      }
    }
    if (isPlaceholder(parsedNewUrl.search)) {
      missing.add("query");
      parsedNewUrl.search = "";
      baseUrl = parsedNewUrl.href;
    }
    if (isPlaceholder(parsedNewUrl.pathname)) throw new Error("Invalid redacted upstream path");
    if (required.has("query") && !parsedNewUrl.search) missing.add("query");
    const allowUnauthenticated = profile.allowUnauthenticated === true && isLoopbackService(parsedNewUrl);
    let sameOrigin = false;
    if (old) {
      try {
        sameOrigin = new URL(old.baseUrl).origin === parsedNewUrl.origin &&
          !differentPlans(old, {baseUrl:String(baseUrl),protocol:profile.protocol});
      } catch { sameOrigin = false; }
    }
    const maskedKey = typeof profile.apiKey === "string" && isPlaceholder(profile.apiKey);
    const suppliedKey = maskedKey ? undefined : profile.apiKey;
    let apiKeys: string[] | undefined;
    if (profile.apiKeys !== undefined) {
      if (!Array.isArray(profile.apiKeys) || !profile.apiKeys.every(k => typeof k === "string")) {
        throw new Error("Invalid upstream API keys");
      }
      const cleaned = [...new Set(profile.apiKeys.map(k => k.trim()).filter(k => k && !isPlaceholder(k)))];
      apiKeys = cleaned.length ? cleaned : undefined;
    }
    if (!apiKeys && suppliedKey === undefined && sameOrigin && old?.apiKeys?.length) {
      apiKeys = old.apiKeys;
    }
    const apiKey = suppliedKey === undefined
      ? (apiKeys?.[0] ?? (sameOrigin ? old?.apiKey : ""))
      : (typeof suppliedKey === "string" ? suppliedKey.trim() : undefined);
    if (typeof apiKey !== "string") throw new Error("Invalid upstream API key");
    const needsKey = !isLoopbackService(parsedNewUrl) || importing || maskedKey || profile.apiKeys !== undefined || profile.repair !== undefined ||
      old?.repair !== undefined || (!sameOrigin && !!old?.apiKey);
    if (!apiKey && needsKey && !allowUnauthenticated) missing.add("apiKey");
    const customHeaders = validateCustomHeaders(profile.customHeaders, sameOrigin ? old?.customHeaders : undefined, missing);
    for (const field of required) {
      if (field.startsWith("header:") && !customHeaders?.[field.slice(7)]?.trim()) missing.add(field);
    }
    const pending = missing.size > 0 || old?.repair !== undefined || profile.repair !== undefined;
    const sources = profile.importSources ?? old?.importSources;
    if (sources !== undefined && (!Array.isArray(sources) || !sources.every(s => typeof s === "string" && /^[a-f0-9]{64}$/.test(s)))) {
      throw new Error("Invalid import sources");
    }
    if (profile.ttfbTimeoutMs !== undefined && (!positiveNumber(profile.ttfbTimeoutMs) || profile.ttfbTimeoutMs > 2_147_483_647)) {
      throw new Error("Invalid upstream timeout");
    }
    if (profile.streamIdleTimeoutMs !== undefined &&
        (typeof profile.streamIdleTimeoutMs !== "number" || !Number.isSafeInteger(profile.streamIdleTimeoutMs) ||
          profile.streamIdleTimeoutMs < 0 || profile.streamIdleTimeoutMs > 2_147_483_647)) {
      throw new Error("Invalid upstream streamIdleTimeoutMs");
    }
    if (profile.continuationMode !== undefined && profile.continuationMode !== "conservative" && profile.continuationMode !== "quick" &&
        profile.continuationMode !== "adaptive" && profile.continuationMode !== "off") {
      throw new Error("Invalid upstream continuationMode");
    }
    if (profile.thoughtPolicy !== undefined && profile.thoughtPolicy !== "responsive") {
      throw new Error("Invalid upstream thoughtPolicy");
    }
    if (profile.maxThoughtChars !== undefined &&
        (typeof profile.maxThoughtChars !== "number" || !Number.isSafeInteger(profile.maxThoughtChars) ||
          profile.maxThoughtChars < 0 || profile.maxThoughtChars > 2_000_000)) {
      throw new Error("Invalid upstream maxThoughtChars");
    }
    if ((profile.defaultModel !== undefined && typeof profile.defaultModel !== "string") ||
        (profile.anthropicVersion !== undefined && typeof profile.anthropicVersion !== "string")) {
      throw new Error("Invalid upstream model or version");
    }
    let enabledModels: string[] | undefined;
    if (profile.enabledModels !== undefined) {
      if (!Array.isArray(profile.enabledModels) || !profile.enabledModels.every(m => typeof m === "string")) {
        throw new Error("Invalid upstream enabledModels");
      }
      const cleaned = [...new Set(profile.enabledModels.map(m => m.trim()).filter(Boolean))];
      enabledModels = cleaned.length ? cleaned : undefined;
    }
    const models = [...(enabledModels ?? []), ...(profile.defaultModel ? [profile.defaultModel] : [])];
    const modelHints = enrolledHints(models, profile.modelHints);
    const sanitizer = { ...DEFAULT_SANITIZER_FLAGS, ...(profile.sanitizer === undefined ? {} : object(profile.sanitizer)) };
    for (const [key, defaultValue] of Object.entries(DEFAULT_SANITIZER_FLAGS)) {
      if (typeof defaultValue === "boolean" && typeof sanitizer[key as keyof typeof sanitizer] !== "boolean") {
        throw new Error("Invalid sanitizer flag");
      }
    }
    if (!["auto", "always", "strip"].includes(sanitizer.preserveReasoningContent) ||
        (sanitizer.maxOutputTokensCap !== undefined && !positiveNumber(sanitizer.maxOutputTokensCap)) ||
        (sanitizer.maxHistoryImages !== undefined && (!Number.isSafeInteger(sanitizer.maxHistoryImages) || sanitizer.maxHistoryImages < 0)) ||
        (sanitizer.maxHistoryToolChars !== undefined && (!Number.isSafeInteger(sanitizer.maxHistoryToolChars) || sanitizer.maxHistoryToolChars < 0)) ||
        (sanitizer.omitParams !== undefined && (!Array.isArray(sanitizer.omitParams) ||
          sanitizer.omitParams.some(key => !["temperature", "top_p", "stop"].includes(key))))) {
      throw new Error("Invalid sanitizer settings");
    }
    if (profile.networkMode !== undefined &&
        profile.networkMode !== "auto" &&
        profile.networkMode !== "direct" &&
        profile.networkMode !== "system-proxy") {
      throw new Error("Invalid upstream networkMode");
    }
    return {
      id: profile.id, name: profile.name, protocol: profile.protocol, baseUrl, apiKey,
      ...(apiKeys && apiKeys.length > 1 ? { apiKeys } : {}),
      enabled: !pending && profile.enabled, defaultModel: profile.defaultModel,
      ...(pending ? { repair: [...missing] } : {}),
      ...(allowUnauthenticated ? { allowUnauthenticated: true } : {}),
      ...(sources ? { importSources: [...new Set(sources)] } : {}),
      ...(enabledModels ? { enabledModels } : {}),
      ...(modelHints ? { modelHints } : {}),
      customHeaders,
      anthropicVersion: profile.anthropicVersion, ttfbTimeoutMs: profile.ttfbTimeoutMs,
      ...(profile.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: profile.streamIdleTimeoutMs } : {}),
      ...(profile.continuationMode !== undefined ? { continuationMode: profile.continuationMode } : {}),
      ...(profile.thoughtPolicy !== undefined ? { thoughtPolicy: profile.thoughtPolicy } : {}),
      ...(profile.maxThoughtChars !== undefined ? { maxThoughtChars: profile.maxThoughtChars } : {}),
      ...(profile.networkMode ? { networkMode: profile.networkMode } : {}),
      sanitizer,
    };
  });
  return { version: 1, upstreams } as UpstreamsConfig;
}

export function validateCustomHeaders(value: unknown, previous?: Record<string, string>, missing?: Set<string>): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  const headers = Object.entries(object(value)).flatMap(([name, value]) => {
    if (typeof value !== "string") throw new Error("Invalid upstream header");
    const resolved = isPlaceholder(value) && previous && Object.hasOwn(previous, name) ? previous[name]! : value;
    if (isPlaceholder(resolved)) {
      if (!missing) throw new Error("Missing upstream header");
      new Headers([[name, ""]]);
      missing.add("header:" + name);
      return [];
    }
    new Headers([[name, resolved]]);
    return [[name, resolved] as const];
  });
  return headers.length ? Object.fromEntries(headers) : undefined;
}

function deriveContexts(routing: RoutesConfig, next: UpstreamsConfig) {
  let changed = false;
  for (const slot of routing.slots) {
    if (!slot.autoContext || !(slot.kind === "orchestrator" || slot.synergy?.enabled)) continue;
    const context = automaticContext(slot, next.upstreams);
    const output = automaticOutput(slot, next.upstreams, context);
    if (slot.maxTokens !== context || slot.maxOutputTokens !== output) {
      slot.maxTokens = context;
      slot.maxOutputTokens = output;
      changed = true;
    }
  }
  return changed;
}

export class BridgeStore {
  readonly dataDir: string;
  private routes: RoutesConfig = { version: 1, defaultSlotId: "", slots: [] };
  private upstreams: UpstreamsConfig = { version: 1, upstreams: [] };
  private watcher?: FSWatcher;
  private reconcile?: NodeJS.Timeout;
  private readonly routeListeners = new Set<(publish: boolean) => void>();

  constructor(private readonly options: BridgeStoreOptions = {}) {
    this.dataDir = options.dataDir ?? DEFAULT_DATA_DIR;
    this.recoverImport();
    this.reload();
    if (options.watch) this.watch();
  }

  getRoutes(): RoutesConfig { return structuredClone(this.routes); }
  /** Only notify after validation and commit. Local-only undo cancels queued publications. */
  onRoutesChanged(listener: (publish: boolean) => void) {
    this.routeListeners.add(listener);
    return () => { this.routeListeners.delete(listener); };
  }

  private notifyRoutes(publish: boolean) {
    for (const listener of this.routeListeners) {
      try { listener(publish); } catch { /* Observers cannot undo an accepted route change. */ }
    }
  }

  getUpstreams(): UpstreamsConfig { return structuredClone(this.upstreams); }
  getUpstream(id: string) { return structuredClone(this.upstreams.upstreams.find(profile => profile.id === id)); }

  getMaskedUpstreams(): { version: 1; upstreams: (MaskedUpstreamProfile & { removeRevision: string })[] } {
    return {
      version: 1,
      upstreams: this.getUpstreams().upstreams.map(profile => {
        const { apiKey, apiKeys, ...upstream } = profile;
        const count = new Set([apiKey, ...(apiKeys ?? [])].map(k => k.trim()).filter(Boolean)).size;
        return {
          ...upstream, removeRevision: importRevision(profile), baseUrl: maskedUrl(upstream.baseUrl),
          customHeaders: upstream.customHeaders && Object.fromEntries(
            Object.keys(upstream.customHeaders).map(name => [name, MASK]),
          ),
          apiKeyMasked: maskApiKey(apiKey), hasApiKey: count > 0, apiKeyCount: count,
        };
      }),
    };
  }

  // A crash before the commit marker (journal removal) restores the exact previous bytes.
  private recoverImport(): void {
    const path = join(this.dataDir, ".import-rollback.json");
    let previous: Record<string, unknown>;
    try { previous = object(JSON.parse(readFileSync(path, "utf8"))); }
    catch (error) { if (isMissing(error)) return; throw error; }
    for (const name of ["routes.json", "upstreams.json","capability-sidecars.json","desktop-prefs.json"]) {
      if (!Object.hasOwn(previous,name) && (name==="capability-sidecars.json" || name==="desktop-prefs.json")) continue;
      const content = previous[name];
      const file = join(this.dataDir, name);
      if (content === null) rmSync(file, { force: true });
      else if (typeof content === "string") atomicWrite(file, content);
      else throw new Error("Invalid import recovery record");
    }
    rmSync(path);
  }

  prepareBundle(upstreams: unknown, routes: unknown, importing = false) {
    // A full local snapshot must restore its own credentials and previous repair status exactly.
    const next = upstreams === undefined ? this.upstreams : validateUpstreams(upstreams, importing ? this.upstreams : undefined, importing);
    const routing = routes === undefined ? this.getRoutes() : structuredClone(validateRoutes(routes));
    const ids = new Set(next.upstreams.map(u => u.id));
    for (const target of Object.values(routing.fallbacks ?? {})) {
      if (target && !ids.has(target.upstreamId)) throw new Error("Unknown fallback provider in import");
    }
    for (const slot of routing.slots) {
      const extra = slot.synergy;
      for (const target of [...slot.targets, slot.visionFallback, extra?.executorTarget, extra?.visionTarget,
        ...(extra?.auxiliaryRoles ?? []).map(role => role.target)]) {
        if (target && !ids.has(target.upstreamId)) throw new Error("Unknown upstream in import");
      }
    }
    if (importing) this.checkRemovedProviders(next, routing);
    const changed = deriveContexts(routing, next);
    return { next, routing: routes === undefined && !changed ? this.routes : routing };
  }

  importBundle(upstreams: unknown, routes: unknown, sync: (routes: RoutesConfig) => void, importing = true): void {
    const { next, routing } = this.prepareBundle(upstreams, routes, importing);
    this.commit(next, routing, sync);
  }

  enableVerified(expected: UpstreamProfile) {
    const next = this.getUpstreams();
    const entry = next.upstreams.find(u => u.id === expected.id);
    if (!entry || entry.repair?.length !== 0 || !isDeepStrictEqual(entry, expected)) throw new Error("Provider changed during verification");
    delete entry.repair;
    entry.enabled = true;
    this.commit(next, this.routes);
    return this.getMaskedUpstreams();
  }

  // Derive before writing so the UI, tray and import paths share the same validation.
  // Local undo never writes to the external client. Include the two companion files in crash recovery.
  restoreLocal(next: UpstreamsConfig, routing: RoutesConfig, extensions:unknown, prefs:unknown) {
    this.commit(next,routing,()=>{},{"capability-sidecars.json":jsonText(extensions),"desktop-prefs.json":jsonText(prefs)}, false);
  }

  private commit(next: UpstreamsConfig, routing: RoutesConfig, sync = this.options.syncRoutes, companions:Record<string,string>={}, publish = true): void {
    let writeRoutes = routing !== this.routes;
    if (!writeRoutes) routing = structuredClone(routing);
    if (deriveContexts(routing, next)) writeRoutes = true;
    if (!writeRoutes && next === this.upstreams) return;
    const previous = this.upstreams;
    if (!writeRoutes) return this.writeProviders(next, publish);
    this.options.beforeChange?.(next === this.upstreams ? "routes" : "import");
    const snapshot: Record<string, string | null> = {};
    for (const name of ["upstreams.json", "routes.json", ...Object.keys(companions)]) {
      try { snapshot[name] = readFileSync(join(this.dataDir, name), "utf8"); }
      catch (error) { if (!isMissing(error)) throw error; snapshot[name] = null; }
    }
    const journal = join(this.dataDir, ".import-rollback.json");
    atomicWrite(journal, jsonText(snapshot), true);
    try {
      if (next !== this.upstreams) atomicWrite(join(this.dataDir, "upstreams.json"), jsonText(next));
      atomicWrite(join(this.dataDir, "routes.json"), jsonText(routing));
      for (const [name,contents] of Object.entries(companions)) atomicWrite(join(this.dataDir,name),contents);
      sync?.(routing);
      rmSync(journal);
      this.upstreams = next;
      this.routes = routing;
    } catch (error) {
      this.recoverImport();
      throw error;
    }
    this.notifyRoutes(publish);
    if (previous !== next) this.options.afterChange?.(previous,next);
  }

  private writeProviders(next: UpstreamsConfig, publish: boolean, beforePublish?: () => void) {
    const previous = this.upstreams;
    this.options.beforeChange?.("upstreams");
    atomicWrite(join(this.dataDir, "upstreams.json"), jsonText(next), false, beforePublish);
    this.upstreams = next;
    this.notifyRoutes(publish);
    this.options.afterChange?.(previous,next);
  }

  // A benchmark may have outlived the profile or its credentials. Check every
  // reviewed revision before committing a single, provider-only transaction.
  setNetworkModes(changes: unknown) {
    if (!Array.isArray(changes) || !changes.length) throw Error("Missing network changes");
    const seen = new Set<string>();
    const patch = changes.map(entry => {
      const {id, revision, networkMode} = object(entry);
      if (typeof id !== "string" || !id || seen.has(id) || typeof revision !== "string" ||
          (networkMode !== "auto" && networkMode !== "direct" && networkMode !== "system-proxy")) {
        throw Error("Invalid network change");
      }
      seen.add(id);
      return {id,revision,networkMode} as const;
    });
    const next = this.getUpstreams();
    for (const {id,revision,networkMode} of patch) {
      const profile = next.upstreams.find(u => u.id === id);
      if (!profile || importRevision(profile) !== revision) return;
      profile.networkMode = networkMode;
    }
    const path = join(this.dataDir,"upstreams.json");
    const changed = new Error("Provider changed");
    const guard = () => {
      try {
        const disk = validateUpstreams(JSON.parse(readFileSync(path, "utf8")));
        if (importRevision(disk) === importRevision(this.upstreams)) return;
      } catch { /* Deleted or partly written outside Dispatch. */ }
      throw changed;
    };
    try {
      guard();
      this.writeProviders(validateUpstreams(next), true, guard);
    } catch (error) {
      if (error === changed) return;
      throw error;
    }
    return this.getMaskedUpstreams();
  }

  setRoutes(value: unknown): RoutesConfig {
    const existing = new Set(this.routes.slots.map(s => s.slotId));
    const routing = structuredClone(validateRoutes(value, existing));
    for (const target of Object.values(routing.fallbacks ?? {})) {
      if (target && !this.getUpstream(target.upstreamId)) throw new Error("Unknown fallback provider");
    }
    this.commit(this.upstreams, routing);
    return this.getRoutes();
  }

  private checkRemovedProviders(next: UpstreamsConfig, routing: RoutesConfig) {
    const keep = new Set(next.upstreams.map(profile => profile.id));
    const removed = this.upstreams.upstreams.filter(profile => !keep.has(profile.id));
    if (!removed.length) return;
    let bindings = this.options.providerBindings?.();
    if (!bindings) {
      try { bindings = JSON.parse(readFileSync(join(this.dataDir, "capability-sidecars.json"), "utf8")); }
      catch (error) { if (!isMissing(error)) throw error; }
    }
    const uses = removed.flatMap(profile => providerReferences(profile.id, routing, bindings));
    if (uses.length) throw new ProviderInUse(uses);
  }

  // Delete only the reviewed profile. Replaying a stale list here could discard
  // a new account or undo another provider's key rotation.
  removeUpstream(id: string, revision: string) {
    const target = this.upstreams.upstreams.find(profile => profile.id === id);
    if (!target || importRevision(target) !== revision) return;
    const next = { ...this.upstreams, upstreams: this.upstreams.upstreams.filter(profile => profile.id !== id) };
    this.checkRemovedProviders(next, this.routes);
    this.commit(next, this.routes);
    return this.getMaskedUpstreams();
  }

  setUpstreams(value: unknown): ReturnType<BridgeStore["getMaskedUpstreams"]> {
    const upstreams = validateUpstreams(value, this.upstreams);
    this.checkRemovedProviders(upstreams, this.routes);
    this.commit(upstreams, this.routes);
    return this.getMaskedUpstreams();
  }

  watch(): void {
    if (this.watcher || this.reconcile) return;
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    // Directory events can coalesce or be dropped, especially during an atomic
    // replacement at startup. Recheck metadata only, and validate before publishing.
    const files = ["routes.json", "upstreams.json"];
    const seen = new Map<string,string>();
    const reconcile = (name?: string) => {
      for (const file of files) {
        if (name && name !== file) continue;
        try {
          const info = statSync(join(this.dataDir, file), {bigint:true, throwIfNoEntry:false});
          const stamp = info ? [info.ino, info.size, info.mtimeNs, info.ctimeNs].join("/") : "missing";
          if (!name && seen.get(file) === stamp) continue;
          this.reload(file);
          seen.set(file, stamp);
        } catch { /* Keep the last valid configuration and retry on the next check. */ }
      }
    };
    this.watcher = watch(this.dataDir, { persistent: false }, (_event, file) => reconcile(file || undefined));
    this.watcher.on("error", () => this.watcher?.close());
    const check = () => {
      if (!this.watcher) return;
      reconcile();
      if (this.watcher) this.reconcile = setTimeout(check, 3000).unref();
    };
    this.reconcile = setTimeout(check, 450).unref();
  }

  close(): void {
    clearTimeout(this.reconcile);
    this.reconcile = undefined;
    this.watcher?.close();
    this.watcher = undefined;
  }

  private reload(file?: string): void {
    if (!file || file === "routes.json") {
      try {
        const raw = JSON.parse(readFileSync(join(this.dataDir, "routes.json"), "utf8"));
        // Load legacy names for repair. Ambiguous requests are rejected by the gateway.
        const ids = new Set<string>(Array.isArray(raw?.slots) ? raw.slots.map((s: ModelSlot) => s.slotId) : []);
        const next = validateRoutes(raw, ids);
        // fs.watch also reports our own writes, including a local-only undo.
        const changed = !isDeepStrictEqual(this.routes, next);
        this.routes = next;
        if (changed) this.notifyRoutes(true);
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
    if (!file || file === "upstreams.json") {
      try {
        const old=this.upstreams;
        this.upstreams = validateUpstreams(JSON.parse(readFileSync(join(this.dataDir, "upstreams.json"), "utf8")));
        if (file && JSON.stringify(old)!==JSON.stringify(this.upstreams)) {
          this.notifyRoutes(true);
          this.options.afterChange?.(old,this.upstreams);
        }
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
  }
}
