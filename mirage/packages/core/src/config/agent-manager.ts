import { randomUUID } from "node:crypto";
import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { discoverableSlots } from "../sanitizer/effort.js";
import type { ModelSlot } from "../types.js";
import type { AgentAction, AgentId, AgentInfo, AgentIssue, AgentPlan, AgentRequest, AgentResult } from "./agent-api.js";
import type { AgentAdapter } from "./agent-adapter.js";
import { digest, privateFile, readImage, writeImage, type Images } from "./agent-files.js";
import { atomicWrite, jsonText } from "./atomic.js";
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
}

interface Journal {
  version: 1;
  origin: string;
  model: string;
  action: "takeover" | "add";
  keyId: string;
  oldKeyId?: string;
  original: Images;
  after: Record<string, string>;
  // A pending transaction can contain any mix of the two known file images.
  pending?: Record<string, string>;
}
interface Context {
  agent: AgentAdapter;
  journal?: Journal;
  current: Images;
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
const keyId = /^[a-f0-9]{24}$/;
const placeholder = "mrg_" + "0".repeat(24) + "_" + "x".repeat(43);

// The desktop runs one instance per profile. Each operation is synchronous and
// bounded to a short allowlist. A renderer can neither pass paths nor supply a plan.
export class AgentManager {
  private readonly adapters = [...standardAdapters, ...extraAdapters, ...toolAdapters, ...desktopAdapters];
  private readonly keys: ClientKeyStore;
  private readonly now: () => number;
  private readonly origin: string;
  private plan?: { id: string; request: AgentRequest; rows: PlanRow[]; expires: number };

  constructor(private readonly options: Options) {
    if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) throw Error("invalid");
    this.keys = new ClientKeyStore(options.dataDir);
    this.now = options.now ?? Date.now;
    this.origin = "http://127.0.0.1:" + options.port;
  }

  private journal(agent: AgentAdapter): Journal | undefined {
    const stored = readImage(this.options.stateDir, agent.id + ".json", 32 * 1024 * 1024);
    if (!stored) return;
    const j = JSON.parse(stored.text) as Journal;
    if (j.version !== 1 || !safeModel(j.model) || !keyId.test(j.keyId) ||
        (j.oldKeyId !== undefined && !keyId.test(j.oldKeyId)) ||
        !["takeover", "add"].includes(j.action) || !Object.keys(j.original).length) throw Error("invalid");
    for (const [name, value] of Object.entries(j.original)) {
      if (!agent.files.includes(name) || typeof j.after[name] !== "string" ||
          (value !== null && (typeof value.text !== "string" || !Number.isInteger(value.mode) ||
           value.mode < 0 || value.mode > 0o777))) throw Error("unsafe");
    }
    return j;
  }

  private ensureIdle(agent: AgentAdapter) {
    if (agent.locks?.some(p => existsSync(join(this.options.home, p)))) throw Error("busy");
  }

  private inspect(agent: AgentAdapter, listing = false): Context {
    const { home, installed } = this.options;
    const { id, name, kind, files, restart, hint } = agent;
    const info: AgentInfo = { id, name, kind, files, restart, hint, detected: false, state: "off", actions: [] };
    const current: Images = {};
    let journal: Journal | undefined;
    try {
      journal = this.journal(agent);
      info.detected = !!journal || [...files, ...(agent.markers ?? [])].some(p => existsSync(join(home, p))) ||
        !!installed?.(agent);
      if (!agent.edit && !journal) {
        info.state = "assisted";
        return { agent, info, current };
      }
      // A validated snapshot remains available even when the live file cannot
      // be read. Do not grant any actions until live checks have also passed.
      if (journal) {
        info.model = journal.model;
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
          info.state = "conflict";
          info.issue = "changed";
          info.actions = ["forget"];
        } else if (journal.pending) {
          info.state = "conflict";
          info.issue = "interrupted";
          info.actions = ["restore"];
        } else {
          info.state = journal.action === "add" ? "added" : "managed";
          const { action, keyId } = journal;
          info.actions = ["restore", ...actions.filter(a => a === "takeover" || action === "add")];
          const grant = this.keys.list().find(g => g.id === keyId);
          if (!grant) info.issue = "revoked";
          else if (journal.origin !== this.origin || !this.slot(journal.model)) info.issue = "unavailable";
          info.verified = !info.issue && !!grant?.lastSuccessAt;
        }
      } else if (info.detected) info.actions = actions;
      else info.issue = "missing";
    } catch (e) {
      info.state = "conflict";
      info.issue = issue(e);
      info.actions = [];
    }
    return { agent, journal, current, info };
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

  private targets(ctx: Context, request: AgentRequest, key = placeholder): Images {
    const { agent, current, journal } = ctx;
    const { action, model } = request;
    if (action === "restore" && journal) return journal.original;
    if (action === "forget" && journal) return {};
    if (!agent.edit || (action !== "add" && action !== "takeover")) throw Error("unsupported");
    const slot = this.slot(model);
    if (!slot || !model) throw Error("unavailable");
    const baseline = { ...current, ...journal?.original };
    const edits = agent.edit({
      action, model, key, root: this.origin, maxTokens: slot.maxTokens, maxOutputTokens: slot.maxOutputTokens,
      files: Object.fromEntries(Object.entries(baseline).map(([p, image]) => [p, image?.text])),
    });
    const output: Images = { ...journal?.original };
    if (!Object.values(edits).some(value => value.includes(key))) throw Error("invalid");
    for (const [path, value] of Object.entries(edits)) {
      if (!agent.files.includes(path) || typeof value !== "string") throw Error("unsafe");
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
      const targets = this.targets(ctx, request);
      const hash = digest([ctx.current, ctx.journal, targets, this.slot(request.model)]);
      return { item: {id, ok: true, files: Object.keys(targets)}, hash };
    } catch (e) {
      return { item: {id, ok: false, issue: issue(e), files: []} };
    }
  }

  preview(input: AgentRequest): AgentPlan {
    this.plan = undefined;
    if (!input || !Array.isArray(input.ids) || !input.ids.length || input.ids.length > this.adapters.length ||
        new Set(input.ids).size !== input.ids.length || !["takeover", "add", "restore", "forget"].includes(input.action) ||
        (input.action === "forget" && input.ids.length !== 1)) throw Error("invalid");
    const request: AgentRequest = { ids: [...input.ids], action: input.action };
    if (request.action === "takeover" || request.action === "add") {
      if (!safeModel(input.model)) throw Error("invalid");
      request.model = input.model;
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
        const ctx = this.inspect(this.adapters.find(a => a.id === item.id)!);
        if (!ctx.info.actions.includes(plan.request.action) ||
            digest([ctx.current, ctx.journal, this.targets(ctx, plan.request), this.slot(plan.request.model)]) !== hash) throw Error("changed");
        this.commit(ctx, plan.request);
        return item;
      } catch (e) {
        return { ...item, ok: false, issue: issue(e) };
      }
    });
  }

  private commit(ctx: Context, request: AgentRequest) {
    const { agent, current, journal } = ctx;
    const { home, stateDir } = this.options;
    const path = join(stateDir, agent.id + ".json");
    const save = (j: Journal) => atomicWrite(path, jsonText(j));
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
    let published = false;
    try {
      if (restore && journal) {
        targets = journal.original;
        next = { ...journal, pending: fingerprints(current) };
        save(next);
      } else if ((action === "takeover" || action === "add") && model) {
        const slot = this.slot(model);
        if (!slot) throw Error("unavailable");
        this.keys.create({ name: agent.name, slotIds: [slot.slotId] }, this.options.slots(), ({key, client}) => {
          targets = this.targets(ctx, request, key);
          const original = Object.fromEntries(Object.keys(targets).map(p => [p, current[p]!]));
          next = { version: 1, origin: this.origin, action, model, keyId: client.id, oldKeyId: journal?.keyId,
            original: { ...original, ...journal?.original }, pending: fingerprints(current), after: fingerprints(targets) };
          save(next);
        });
      }
      if (!next) throw Error("invalid");
      for (const [name, desired] of Object.entries(targets)) {
        this.ensureIdle(agent);
        // writeImage may throw during verification after replacing the file.
        attempted.push(name);
        writeImage(home, name, current[name]!, desired);
      }
      for (const name of attempted) {
        if (digest(readImage(home, name)) !== digest(targets[name])) throw Error("changed");
      }
      published = true;
      if (next.oldKeyId) this.keys.revoke(next.oldKeyId);
      if (restore) {
        this.keys.revoke(next.keyId);
        unlinkSync(path);
      } else {
        save({ ...next, pending: undefined, oldKeyId: undefined });
      }
    } catch (e) {
      // Never roll back over a third-party edit. Leave the journal for explicit
      // recovery if the files, key store or journal can no longer be reconciled.
      if (!next) throw e;
      if (published) throw Error("interrupted");
      try {
        if (!restore) this.keys.revoke(next.keyId);
        for (const name of attempted.reverse()) {
          this.ensureIdle(agent);
          if (digest(readImage(home, name)) === digest(current[name])) continue;
          // Only the exact published image is safe to roll back. Any unknown
          // state (including a failed reread) leaves the pending snapshot intact.
          writeImage(home, name, targets[name]!, current[name]!);
        }
        if (journal) save(journal);
        else if (existsSync(path)) unlinkSync(path);
      } catch { throw Error("interrupted"); }
      throw e;
    }
  }
}
