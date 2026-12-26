import { randomUUID } from "node:crypto";
import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { clientModelDisplayName, discoverableSlots } from "../sanitizer/effort.js";
import type { ModelSlot } from "../types.js";
import type { ClaudeModelTiers, AgentAction, AgentId, AgentInfo, AgentIssue, AgentLaunchHandle, AgentLaunchRequest, AgentPlan, AgentRequest, AgentResult } from "./agent-api.js";
import { agentModels, type AgentLaunch, type AgentModel, type AgentAdapter } from "./agent-adapter.js";
import { digest, privateFile, readImage, writeImage, type Images } from "./agent-files.js";
import { atomicWrite, jsonText } from "./atomic.js";
import { ensureParents, removeCreatedParents, type CreatedDirectory } from "./agent-directories.js";
import { restoreExternalEdits, sameSettings } from "./agent-merge.js";
import { ClientKeyStore } from "./client-keys.js";
import { standardAdapters } from "./agent-standard.js";
import { toolAdapters } from "./agent-tools.js";
import { desktopAdapters } from "./agent-desktops.js";
import { extraAdapters } from "./agent-extra.js";

interface Options {
  home: string;
  dataDir: string;
  stateDir: string;
  port: number;
  slots(): ModelSlot[];
  installed?(agent: AgentAdapter): boolean;
  now?(): number;
  clientBusy?(id: string): boolean;
  /** Clients whose config is only safe to refresh while they are closed. */
  syncBlocked?(id: AgentId): boolean;
  /** Main process only: starts a detached client with temporary environment overrides. */
  launch?(request: AgentLaunchRequest): AgentLaunchHandle;
  /** Main process only: checks trusted executable and terminal availability without spawning. */
  launchReady?(command: string): boolean;
}

interface Journal {
  tierModels?: ClaudeModelTiers;
  version: 1;
  origin: string;
  model: string;
  action: "takeover" | "add";
  keyId: string;
  oldKeyId?: string;
  // An explicit add → takeover remembers the prior selection, never its key.
  addedModel?: string;
  addedAllSlots?: boolean;
  // Required to reconstruct the original export even if the live directory has changed.
  catalog?: AgentModel[];
  limits?: Pick<ModelSlot, "maxTokens" | "maxOutputTokens">;
  created?: CreatedDirectory[];
  original: Images;
  // Preserve the first snapshot separately from any independently edited preferences.
  reconciled?: Images;
  after: Record<string, string>;
  // A pending transaction can contain any mix of the two known file images.
  pending?: Record<string, string>;
}
interface Operation extends AgentRequest {
  // Set only by the main process to undo a takeover of a pre-catalog addition.
  legacyAddition?: boolean;
}

interface Context {
  agent: AgentAdapter;
  journal?: Journal;
  current: Images;
  baseline?: Images;
  info: AgentInfo;
}
interface PlanRow { item: AgentResult; hash?: string }
const fingerprints = (files: Images) => Object.fromEntries(Object.entries(files).map(([name, data]) => [name, digest(data)]));
const matches = (j: Journal, current: Images) => Object.keys(j.original).every(name => {
  const hash = digest(current[name]);
  return hash === j.after[name] || hash === j.pending?.[name] || (!!j.pending && hash === digest(j.original[name]));
});
const permitted = ["conflict","unsupported","unsafe","changed","invalid","missing","permission","revoked","failed","interrupted","busy","expired","unavailable"];
function issue(e: unknown): AgentIssue {
  if (e instanceof Error && permitted.includes(e.message)) return e.message as AgentIssue;
  if (["EPERM", "EACCES", "EROFS"].includes((e as NodeJS.ErrnoException)?.code ?? "")) return "permission";
  return "failed";
}
const safeModel = (s: unknown): s is string => typeof s === "string" && !!s && s.length <= 256 &&
  !/[\x00-\x1f\x7f]|mrg_|[0-9a-f]{48}/i.test(s);
function checkedTiers(tiers: ClaudeModelTiers): ClaudeModelTiers {
  if (!tiers || typeof tiers !== "object" || Array.isArray(tiers) ||
      Object.entries(tiers).some(([family, id]) =>
        !["opus", "sonnet", "haiku", "fable"].includes(family) || !safeModel(id))) throw Error("invalid");
  return { ...tiers };
}
const keyId = /^[a-f0-9]{24}$/;
const journalLimit = 32 * 1024 * 1024;
const placeholder = "mrg_" + "0".repeat(24) + "_" + "x".repeat(43);
const envName = /^[A-Za-z_][A-Za-z0-9_]*$/;

function validateLaunch(launch: AgentLaunch, key: string) {
  if (!launch || !Array.isArray(launch.args) || launch.args.length > 64 ||
      launch.args.some(arg => typeof arg !== "string" || arg.includes("\0") || arg.includes(key))) {
    throw Error("invalid");
  }
  const entries = Object.entries(launch.env ?? {});
  if (!entries.length || entries.length > 64 ||
      !entries.every(([name, value]) => envName.test(name) && typeof value === "string" && !value.includes("\0") && value.length <= 4096) ||
      !entries.some(([, value]) => value === key)) throw Error("invalid");
}

// The desktop runs one instance per profile. Each operation is synchronous and
// bounded to a short allowlist. A renderer can neither pass paths nor supply a plan.
export class AgentManager {
  private readonly adapters = [...standardAdapters, ...extraAdapters, ...toolAdapters, ...desktopAdapters];
  private readonly keys: ClientKeyStore;
  private readonly now: () => number;
  private readonly origin: string;
  private readonly temporary = new Map<string, AgentId>();
  hasTemporary(id: AgentId) { return [...this.temporary.values()].includes(id); }
  private plan?: { id: string; request: AgentRequest; rows: PlanRow[]; expires: number };

  constructor(private readonly options: Options) {
    if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) throw Error("invalid");
    this.keys = new ClientKeyStore(options.dataDir);
    try { this.keys.revokeTemporary(); }
    catch { /* A damaged stale record must not block startup. */ }
    this.now = options.now ?? Date.now;
    this.origin = "http://127.0.0.1:" + options.port;
  }

  // Temporary launch keys are revoked on process exit and on application quit.
  close() {
    for (const id of this.temporary.keys()) {
      try { this.keys.revoke(id); this.temporary.delete(id); } catch { /* Retried on the next start. */ }
    }
  }

  private canLaunch(agent: AgentAdapter, info: AgentInfo) {
    const command = agent.command;
    return !!this.options.launch && !!agent.launch && !!command &&
      /^[a-z0-9][a-z0-9_-]*$/i.test(command) && (!this.options.launchReady || this.options.launchReady(command)) &&
      info.detected;
  }

  private launchHash(agent: AgentAdapter, model: string, tierModels?: ClaudeModelTiers) {
    return digest([this.origin, agent.id, agent.command, model, tierModels, this.options.slots()]);
  }

  private launchPrompt(agent: AgentAdapter, model: string, key: string, tierModels?: ClaudeModelTiers) {
    const slot = this.slot(model);
    if (!slot) throw Error("unavailable");
    const catalog = this.catalog();
    if (catalog.some(entry => !safeModel(entry.model))) throw Error("invalid");
    return { slot, context: {
      root: this.origin, key, model, catalog, tierModels,
      displayName: catalog.find(entry => entry.model === model)?.displayName,
      maxTokens: slot.maxTokens, maxOutputTokens: slot.maxOutputTokens,
    } };
  }

  private launch(agent: AgentAdapter, model: string, tierModels?: ClaudeModelTiers) {
    if (!agent.launch || !agent.command || !this.options.launch) throw Error("unsupported");
    const { slot, context } = this.launchPrompt(agent, model, "", tierModels);
    const issued = this.keys.create(
      { name: agent.name + " (launch)", slotIds: [...new Set([slot.slotId, ...Object.values(tierModels ?? {}).map(id => this.slot(id)!.slotId)])] }, this.options.slots(), undefined, { temporary: true });
    const cleanup = () => {
      if (!this.temporary.has(issued.client.id)) return;
      try { this.keys.revoke(issued.client.id); this.temporary.delete(issued.client.id); }
      catch { /* Retried on close or the next start. */ }
    };
    this.temporary.set(issued.client.id,agent.id);
    let handedOff = false;
    try {
      const launch = agent.launch({ ...context, key: issued.key });
      validateLaunch(launch, issued.key);
      const handle = this.options.launch({ command: agent.command, args: [...launch.args], env: { ...launch.env } });
      if (typeof handle?.exited?.then !== "function") throw Error("unsupported");
      handedOff = true;
      try { void handle.exited.then(cleanup, cleanup); }
      catch (error) { cleanup(); throw error; }
    } catch (error) {
      if (!handedOff) cleanup();
      throw error;
    }
  }

  private journal(agent: AgentAdapter): Journal | undefined {
    const stored = readImage(this.options.stateDir, agent.id + ".json", journalLimit);
    if (!stored) return;
    const j = JSON.parse(stored.text) as Journal;
    if (j.version !== 1 || !safeModel(j.model) || !keyId.test(j.keyId) ||
        (j.oldKeyId !== undefined && !keyId.test(j.oldKeyId)) ||
        (j.addedModel !== undefined && (j.action !== "takeover" || !safeModel(j.addedModel))) ||
        (j.created !== undefined && (!Array.isArray(j.created) || j.created.some(dir =>
          typeof dir?.name !== "string" || typeof dir.identity !== "string" ||
          !agent.files.some(file => file.startsWith(dir.name + "/"))))) ||
        !["takeover", "add"].includes(j.action) || !Object.keys(j.original).length) throw Error("invalid");
    if (j.addedAllSlots !== undefined && (!j.addedModel || typeof j.addedAllSlots !== "boolean")) throw Error("invalid");
    if (j.tierModels !== undefined) {
      if (agent.id !== "claude" || !j.catalog) throw Error("invalid");
      checkedTiers(j.tierModels);
    }
    if (j.catalog !== undefined) {
      agentModels({tierModels:j.tierModels, catalog:j.catalog, action:j.action, model:j.model, key:placeholder, root:j.origin, files:{}});
    }
    for (const images of [j.original, j.reconciled]) {
      if (images === undefined) continue;
      if (Object.keys(images).length !== Object.keys(j.original).length) throw Error("unsafe");
      for (const [name, value] of Object.entries(images)) {
        if (!Object.hasOwn(j.original, name) || !agent.files.includes(name) || typeof j.after[name] !== "string" ||
            (value !== null && (typeof value.text !== "string" || !Number.isInteger(value.mode) ||
             value.mode < 0 || value.mode > 0o777))) throw Error("unsafe");
      }
    }
    return j;
  }

  private ensureIdle(agent: AgentAdapter) {
    if (agent.locks?.some(p => existsSync(join(this.options.home, p)))) throw Error("busy");
  }

  // Recover only the designated key from owned files. Never persist it in the journal.
  private managedKey(journal: Journal, current: Images) {
    const keys = new Set<string>();
    const pattern = new RegExp("mrg_" + journal.keyId + "_[A-Za-z0-9_-]{43}", "g");
    for (const path of Object.keys(journal.original)) {
      for (const key of current[path]?.text.match(pattern) ?? []) keys.add(key);
    }
    const [key] = keys;
    if (keys.size !== 1 || !key) throw Error("changed");
    return key;
  }

  // Reconstruct the published image using the adapter and the credential still
  // present in the live files. Never presume a changed template is mergeable.
  private reconcile(agent: AgentAdapter, journal: Journal, current: Images): Images {
    if (journal.pending || !agent.edit) throw Error("changed");
    const key = this.managedKey(journal, current);
    const limits = journal.limits ?? this.slot(journal.model);
    const previous = journal.reconciled ?? journal.original;
    const edit = agent.edit;
    const render = (baseline: Images, historical: boolean) => edit({
      historical,
      action: journal.action, model: journal.model, tierModels: journal.tierModels, root: journal.origin, key, catalog: journal.catalog,
      displayName: journal.catalog?.find(entry => entry.model === journal.model)?.displayName,
      maxTokens: limits?.maxTokens, maxOutputTokens: limits?.maxOutputTokens,
      files: Object.fromEntries(Object.entries({ ...current, ...baseline }).map(([p, f]) => [p, f?.text])),
    });
    // Recover a previous template only when the complete generated file set
    // matches the original pinned digests. Never rewrite arbitrary user text.
    const verified = (historical: boolean) => {
      const files = render(previous, historical);
      if (Object.keys(files).some(name => !Object.hasOwn(previous, name)) || Object.keys(previous).some(name =>
        digest(files[name] === undefined ? previous[name] : privateFile(files[name]!)) !== journal.after[name])) {
        throw Error("changed");
      }
      return files;
    };
    let historical = false;
    let generated;
    try { generated = verified(false); }
    catch {
      historical = true;
      generated = verified(true);
    }
    const baseline = { ...previous };
    for (const [name, original] of Object.entries(previous)) {
      if (digest(current[name]) === journal.after[name]) continue;
      const text = generated[name];
      if (!text) throw Error("changed");
      const managed = privateFile(text);
      if (digest(managed) !== journal.after[name]) throw Error("changed");
      const restored = restoreExternalEdits(name, original, managed, current[name]!);
      if (restored?.text.includes(key)) throw Error("changed");
      baseline[name] = restored;
    }
    // Also enforce the adapter's own checks against ambiguous providers and
    // incompatible auth settings before offering the result as a baseline.
    for (const [name, value] of Object.entries(render(baseline, historical))) {
      const live = current[name];
      if (!live || !sameSettings(name, value, live.text)) throw Error("changed");
    }
    return baseline;
  }

  private inspect(agent: AgentAdapter, listing = false): Context {
    const { home, installed } = this.options;
    const { id, name, kind, files, restart, hint } = agent;
    const info: AgentInfo = { id, name, kind, files, restart, hint, detected: false, state: "off", actions: [] };
    info.defaultCapable = !!agent.edit && !agent.addOnly;
    const current: Images = {};
    let journal: Journal | undefined;
    let baseline: Images | undefined;
    try {
      info.detected = [...files, ...(agent.markers ?? [])].some(p => existsSync(join(home, p))) || !!installed?.(agent);
      journal = this.journal(agent);
      info.detected = info.detected || !!journal;
      if (!agent.edit && !journal) {
        info.state = "assisted";
        if (this.canLaunch(agent, info)) info.actions.push("launch");
        return { agent, info, current };
      }
      // A validated snapshot remains available even when the live file cannot
      // be read. Do not grant any actions until live checks have also passed.
      if (journal) {
        info.model = journal.model;
        if (journal.tierModels) info.tierModels = journal.tierModels;
        info.keyId = journal.keyId;
        info.files = Object.keys(journal.original);
      }
      this.ensureIdle(agent);
      // Detection alone never scans unmanaged client credentials.
      if (!listing || journal) for (const path of files) current[path] = readImage(home, path);
      const actions: AgentAction[] = [];
      if (agent.edit && !agent.addOnly) actions.push("takeover");
      if (agent.edit && (agent.canAdd || agent.addOnly)) actions.push("add");
      if (journal) {
        if (!matches(journal, current)) {
          try {
            baseline = this.reconcile(agent, journal, current);
            info.preserveEdits = true;
          } catch {
            info.state = "conflict";
            info.issue = "changed";
            info.actions = this.canLaunch(agent, info) ? ["launch", "forget"] : ["forget"];
            return { agent, journal, current, info };
          }
        }
        if (journal.pending) {
          info.state = "conflict";
          info.issue = "interrupted";
          info.actions = ["restore"];
        } else {
          info.state = journal.action === "add" ? "added" : "managed";
          const { action, keyId } = journal;
          info.actions = ["restore", ...actions.filter(a => a === "takeover" || action === "add")];
          if (journal.addedModel) info.restoreToAdded = true;
          try {
            const grant = this.keys.get(keyId);
            if (!grant) info.issue = "revoked";
            else if (journal.origin !== this.origin || !this.slot(journal.model)) info.issue = "unavailable";
            if (grant) {
              info.allSlots = grant.allSlots === true;
              // Codex fetches the directory on demand. Only its default needs to stay valid.
              info.catalogChanged = info.allSlots && id !== "codex" &&
                digest(journal.catalog ?? []) !== digest(this.catalog());
            }
            info.verified = !info.issue && !!grant?.lastSuccessAt;
          } catch (e) {
            // A damaged grant can still be removed by its validated ID.
            info.issue = issue(e);
            info.actions = ["restore"];
          }
        }
      } else if (info.detected) info.actions = actions;
      else info.issue = "missing";
      if (this.canLaunch(agent, info)) info.actions.push("launch");
    } catch (e) {
      info.state = "conflict";
      info.issue = issue(e);
      info.actions = this.canLaunch(agent, info) ? ["launch"] : [];
    }
    return { agent, journal, current, info, baseline: baseline ?? journal?.reconciled ?? journal?.original };
  }

  private catalog(): AgentModel[] {
    return discoverableSlots(this.options.slots()).groups.flatMap(({slot, ids}) => {
      const named = slot.displayName ? slot : {...slot, displayName: slot.slotId};
      return ids.map(model => {
        const label = clientModelDisplayName(named, model);
        // A pasted credential or control character must not become a client label or snapshot.
        return {model, displayName: safeModel(label) ? label : model,
          maxTokens: slot.maxTokens, maxOutputTokens: slot.maxOutputTokens};
      });
    });
  }

  private slot(model?: string) {
    if (!safeModel(model)) return;
    return discoverableSlots(this.options.slots()).groups.find(g => g.ids.includes(model))?.slot;
  }

  // Native shell only. The renderer receives a boolean, never this path.
  backupPath(id: unknown): string | undefined {
    const agent = this.adapters.find(a => a.id === id);
    if (agent && this.journal(agent)) return join(this.options.stateDir, agent.id + ".json");
  }

  list(): AgentInfo[] {
    return this.adapters.map(agent => this.inspect(agent, true).info);
  }

  // No renderer-supplied model, action, file or credential. A refresh is narrower
  // than a takeover: it can only republish an existing grant to its own files.
  syncCatalogs(id?: AgentId): AgentResult[] {
    if (id !== undefined && !this.adapters.some(a => a.id === id)) throw Error("invalid");
    const results: AgentResult[] = [];
    for (const agent of this.adapters) {
      if (id !== undefined && agent.id !== id) continue;
      const item: AgentResult = {id: agent.id, ok: true, files: []};
      try {
        if (!agent.edit || agent.id === "codex" ||
            !existsSync(join(this.options.stateDir, agent.id + ".json"))) {
          if (id !== undefined) throw Error("unsupported");
          continue;
        }
        const ctx = this.inspect(agent, true);
        const { journal, info } = ctx;
        if (info.issue) throw Error(info.issue);
        if (!journal?.catalog || !info.allSlots || journal.pending || journal.oldKeyId ||
            !info.actions.includes(journal.action)) {
          if (id !== undefined) throw Error("unsupported");
          continue;
        }
        if (!info.catalogChanged) {
          if (id !== undefined) results.push(item);
          continue;
        }
        if (this.options.syncBlocked?.(agent.id)) throw Error("busy");
        const key = this.managedKey(journal, ctx.current);
        const grant = this.keys.authenticate(key);
        if (!grant || grant.id !== journal.keyId) throw Error("revoked");
        if (!grant.allSlots || (agent.id === "claude-desktop") !== !!grant.claudeDesktop) throw Error("unsupported");
        const request = {ids: [agent.id], action: journal.action, model: journal.model, tierModels: journal.tierModels};
        const targets = this.targets(ctx, request, key);
        for (const [name, desired] of Object.entries(targets)) {
          if (!Object.hasOwn(journal.original, name) || !desired || !ctx.current[name]) throw Error("changed");
          if (digest(desired) !== digest(ctx.current[name])) item.files.push(name);
        }
        if (info.preserveEdits) item.preserveEdits = true;
        this.commit(ctx, request, targets);
        results.push(item);
      } catch (e) {
        results.push({id: agent.id, ok: false, issue: issue(e), files: []});
      }
    }
    return results;
  }

  private operation(ctx: Context, request: AgentRequest): Operation {
    if (request.fullRestore && !ctx.info.restoreToAdded) throw Error("unsupported");
    if (request.action === "restore" && !request.fullRestore && ctx.info.restoreToAdded) {
      return { ids: [ctx.agent.id], action: "add", model: ctx.journal!.addedModel, legacyAddition: !ctx.journal!.addedAllSlots };
    }
    return request;
  }

  private fingerprint(ctx: Context, operation: Operation, targets: Images) {
    const scope = !operation.model ? undefined : operation.legacyAddition
      ? this.slot(operation.model) : this.options.slots();
    return digest([ctx.current, ctx.journal, targets, scope, operation.tierModels]);
  }

  private targets(ctx: Context, request: Operation, key = placeholder): Images {
    const { agent, current, journal } = ctx;
    const { action, model } = request;
    // Recheck here both at preview and at apply. An unrelated client's
    // active request must not prevent this client from restoring its files.
    if (journal && (this.options.clientBusy?.(journal.keyId) ||
        (journal.oldKeyId && this.options.clientBusy?.(journal.oldKeyId)))) throw Error("busy");
    if (action === "restore" && ctx.baseline) return ctx.baseline;
    if (action === "forget" && journal) return {};
    if (!agent.edit || (action !== "add" && action !== "takeover")) throw Error("unsupported");
    const slot = this.slot(model);
    if (!slot || !model) throw Error("unavailable");
    const baseline = { ...current, ...ctx.baseline };
    const catalog = request.legacyAddition ? undefined : this.catalog();
    if (catalog?.some(entry => !safeModel(entry.model))) throw Error("invalid");
    const edits = agent.edit({
      catalog, tierModels: agent.id === "claude" ? request.tierModels : undefined,
      action, model, key, root: this.origin, displayName: catalog?.find(entry => entry.model === model)?.displayName,
      maxTokens: slot.maxTokens, maxOutputTokens: slot.maxOutputTokens,
      files: Object.fromEntries(Object.entries(baseline).map(([p, image]) => [p, image?.text])),
    });
    const output: Images = { ...ctx.baseline };
    // Multiple files are valid (one can contain the credential and another the URL).
    // Require our exact loopback port, including for the final non-placeholder render.
    const gateway = new RegExp("(^|[\\s\"'\\x60=])" + this.origin.replaceAll(".", "\\.") + "(?=$|[/\\s\"'\\x60#])");
    const values = Object.values(edits);
    if (!values.some(value => value.includes(key)) || !values.some(value => gateway.test(value))) throw Error("invalid");
    for (const [path, value] of Object.entries(edits)) {
      if (!agent.files.includes(path) || typeof value !== "string" || Buffer.byteLength(value) > 2 * 1024 * 1024) throw Error("unsafe");
      output[path] = privateFile(value);
    }
    return output;
  }

  private prepare(id: AgentId, request: AgentRequest): PlanRow {
    const agent = this.adapters.find(a => a.id === id);
    if (!agent) throw Error("invalid");
    const ctx = this.inspect(agent);
    try {
      if (!ctx.info.actions.includes(request.action)) throw Error(ctx.info.issue ?? "unsupported");
      if (request.action === "launch") {
        if (!agent.launch || !agent.command || !this.options.launch) throw Error("unsupported");
        const model = request.model;
        if (!safeModel(model)) throw Error("invalid");
        const probe = "mrg_" + "a".repeat(24) + "_" + "b".repeat(43);
        validateLaunch(agent.launch(this.launchPrompt(agent, model, probe, request.tierModels).context), probe);
        return { item: { id, ok: true, files: [] }, hash: this.launchHash(agent, model, request.tierModels) };
      }
      const operation = this.operation(ctx, request);
      const targets = this.targets(ctx, operation);
      const hash = this.fingerprint(ctx, operation, targets);
      const item: AgentResult = { id, ok: true, files: Object.keys(targets) };
      if (operation !== request) item.restoreToAdded = true;
      if (ctx.info.preserveEdits) item.preserveEdits = true;
      return { item, hash };
    } catch (e) {
      return { item: {id, ok: false, issue: issue(e), files: []} };
    }
  }

  preview(input: AgentRequest): AgentPlan {
    this.plan = undefined;
    if (!input || !Array.isArray(input.ids) || !input.ids.length || input.ids.length > this.adapters.length ||
        new Set(input.ids).size !== input.ids.length || !["takeover", "add", "restore", "forget", "launch"].includes(input.action) ||
        ((input.action === "forget" || input.action === "launch") && input.ids.length !== 1)) throw Error("invalid");
    const request: AgentRequest = { ids: [...input.ids], action: input.action };
    if (input.fullRestore !== undefined && typeof input.fullRestore !== "boolean") throw Error("invalid");
    if (input.fullRestore) {
      if (request.action !== "restore" || request.ids.length !== 1) throw Error("invalid");
      request.fullRestore = true;
    }
    if (request.action === "takeover" || request.action === "add" || request.action === "launch") {
      if (!safeModel(input.model)) throw Error("invalid");
      request.model = input.model;
    }
    if (input.tierModels !== undefined) {
      if (!request.ids.includes("claude") || !["takeover", "launch"].includes(request.action)) throw Error("invalid");
      request.tierModels = checkedTiers(input.tierModels);
    }
    const rows = request.ids.map(id => this.prepare(id, request));
    const id = randomUUID();
    this.plan = { id, request, rows, expires: this.now() + 120_000 };
    return structuredClone({id, request, items: rows.map(row => row.item)});
  }

  apply(id: string): AgentResult[] {
    const plan = this.plan;
    if (!plan || plan.id !== id) throw Error("expired");
    this.plan = undefined;
    return plan.rows.map(({item, hash}) => {
      if (!item.ok) return item;
      try {
        if (this.now() >= plan.expires) throw Error("expired");
        const agent = this.adapters.find(a => a.id === item.id)!;
        const ctx = this.inspect(agent);
        if (plan.request.action === "launch") {
          if (!ctx.info.actions.includes("launch") || !agent.launch || !agent.command || !this.options.launch) {
            throw Error(ctx.info.issue ?? "changed");
          }
          if (!plan.request.model || this.launchHash(agent, plan.request.model, plan.request.tierModels) !== hash) throw Error("changed");
          this.launch(agent, plan.request.model, plan.request.tierModels);
          return item;
        }
        if (!ctx.info.actions.includes(plan.request.action)) throw Error("changed");
        const operation = this.operation(ctx, plan.request);
        if (this.fingerprint(ctx, operation, this.targets(ctx, operation)) !== hash) throw Error("changed");
        this.commit(ctx, operation);
        return item;
      } catch (e) {
        return { ...item, ok: false, issue: issue(e) };
      }
    });
  }

  private commit(ctx: Context, request: Operation, refresh?: Images) {
    const { agent, current, journal } = ctx;
    const { home, stateDir } = this.options;
    const path = join(stateDir, agent.id + ".json");
    const save = (j: Journal) => {
      const text = jsonText(j);
      if (Buffer.byteLength(text) > journalLimit) throw Error("unsafe");
      atomicWrite(path, text);
    };
    const { action, model } = request;
    if (action === "forget" && journal) {
      this.keys.revoke(journal.keyId);
      if (journal.oldKeyId) this.keys.revoke(journal.oldKeyId);
      unlinkSync(path);
      return;
    }

    const restore = action === "restore";
    let next: Journal | undefined;
    let targets: Images = {};
    const attempted: string[] = [];
    const created: CreatedDirectory[] = [];
    let irreversible = false;
    try {
      if (restore && journal) {
        targets = ctx.baseline!;
        next = { ...journal, original: targets, reconciled: undefined, pending: fingerprints(current) };
        save(next);
      } else if ((action === "takeover" || action === "add") && model) {
        const slot = this.slot(model);
        if (!slot) throw Error("unavailable");
        const limits = { maxTokens: slot.maxTokens, maxOutputTokens: slot.maxOutputTokens };
        const publish: NonNullable<Parameters<ClientKeyStore["createForCatalog"]>[2]> = ({key, client}) => {
          targets = this.targets(ctx, request, key);
          const original = Object.fromEntries(Object.keys(targets).map(p => [p, current[p]!]));
          next = { version: 1, origin: this.origin, action, model, keyId: client.id, oldKeyId: journal?.keyId,
            tierModels: agent.id === "claude" ? request.tierModels : undefined,
            catalog: client.allSlots ? this.catalog() : undefined,
            addedAllSlots: action === "takeover" ? (journal?.action === "add" ? !!journal.catalog : journal?.addedAllSlots) : undefined,
            addedModel: action === "takeover" ? (journal?.action === "add" ? journal.model : journal?.addedModel) : undefined,
            limits,
            created: journal?.created, original: { ...original, ...ctx.baseline },
            pending: fingerprints(current), after: fingerprints(targets) };
          save(next);
        };
        if (refresh && journal) {
          targets = refresh;
          next = { ...journal, limits, catalog: this.catalog(),
            reconciled: ctx.info.preserveEdits ? ctx.baseline : journal.reconciled,
            pending: fingerprints(current), after: fingerprints(targets) };
          save(next);
        } else if (request.legacyAddition) {
          this.keys.create({name:agent.name, slotIds:[slot.slotId]}, this.options.slots(), publish);
        } else {
          this.keys.createForCatalog(agent.name, this.options.slots(), publish,
            agent.id === "claude-desktop" ? {claudeDesktop: true} : undefined);
        }
      }
      if (!next) throw Error("invalid");
      for (const [name, desired] of Object.entries(targets)) {
        this.ensureIdle(agent);
        if (refresh && digest(current[name]) === digest(desired)) continue;
        if (!current[name] && desired) {
          const before = created.length;
          ensureParents(home, name, created);
          if (before !== created.length) {
            next.created = [...(journal?.created ?? []), ...created];
            save(next);
          }
        }
        // writeImage may throw during verification after replacing the file.
        attempted.push(name);
        writeImage(home, name, current[name]!, desired);
      }
      for (const name of Object.keys(targets)) {
        if (digest(readImage(home, name)) !== digest(targets[name])) throw Error("changed");
      }
      // A failed rekey must leave the previous grant and files in place.
      // Once the old grant is actually gone it is unsafe to roll back to it.
      if (next.oldKeyId) this.keys.revoke(next.oldKeyId);
      // A refresh has no irreversible grant change. Roll it back even when
      // the final journal write fails after successful client verification.
      irreversible = !refresh;
      if (restore) {
        this.keys.revoke(next.keyId);
        unlinkSync(path);
        removeCreatedParents(home, agent.files, next.created ?? []);
      } else {
        // Returning to add-only may release a separate defaults file. The
        // client can edit it freely without blocking removal of the provider.
        if (!refresh) for (const name of Object.keys(next.original)) {
          if (next.after[name] === digest(next.original[name])) {
            delete next.original[name];
            delete next.after[name];
          }
        }
        save({ ...next, pending: undefined, oldKeyId: undefined });
      }
    } catch (e) {
      // Never roll back over a third-party edit. Leave the journal for explicit
      // recovery if the files, key store or journal can no longer be reconciled.
      if (!next) throw e;
      if (irreversible) throw Error("interrupted");
      let interrupted = false;
      if (!restore && !refresh) {
        try { this.keys.revoke(next.keyId); } catch { interrupted = true; }
      }
      for (const name of attempted.reverse()) {
        try {
          this.ensureIdle(agent);
          if (digest(readImage(home, name)) === digest(current[name])) continue;
          // A concurrent edit in one file must not block safe rollback of the others.
          writeImage(home, name, targets[name]!, current[name]!);
        } catch { interrupted = true; }
      }
      if (interrupted && restore && journal && !journal.pending) {
        // If the only obstacle was a new, independent preference, the active
        // managed images can still be proven against the previous journal.
        // Reopen the old plan for a fresh preview, never reuse its stale result.
        try {
          this.ensureIdle(agent);
          const latest = Object.fromEntries(agent.files.map(name => [name, readImage(home, name)]));
          if (!matches(journal, latest)) this.reconcile(agent, journal, latest);
          save(journal);
        } catch { throw Error("interrupted"); }
        throw Error("changed");
      }
      if (interrupted) throw Error("interrupted");
      removeCreatedParents(home, agent.files, created);
      try {
        if (journal) save(journal);
        else if (existsSync(path)) unlinkSync(path);
      } catch { throw Error("interrupted"); }
      throw e;
    }
  }
}
