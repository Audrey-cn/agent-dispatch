import { privateDispatchDirectory } from "./dispatch-paths.js";
import { trustedExecutable } from "./dispatch-executable.js";
import { execFile, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { statsWindow, type DispatchAPI, type DispatchPoolReport, type DispatchQuality, type DispatchRoute, type DispatchTask, type DispatchStats, type StatsPeriod } from "@agy-mirage/core";

type Gateway = {
  dispatchRoutes(): DispatchRoute[];
  dispatchRouteKey(id: string): string;
  openDispatch(id: string, executor?: "claude"): { endpoint: string; key: string; model: string; close(): void };
};
type Worker = { program: string; args: string[] };
type Job = Parameters<DispatchAPI["run"]>[0];
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const taskId = /^[a-f0-9]{32}$/;
const digest = /^[a-f0-9]{64}$/;
const kinds = ["count", "json", "summarize", "prompt", "review"];
const usesModel = (kind: Job["kind"]) => kind !== "count" && kind !== "json";
const maxWorkers = 8;
const maxWrites = 5; // Leave room for paging, status and detail during parallel submissions.

// No PATH lookup or shell wrappers. Resolve only the native installer's version links
// or a direct binary at a fixed location. Recheck on every invocation, not just status.
function claudeExecutable(): string | undefined {
  if (process.platform === "win32") return;
  let home: string;
  try { home = realpathSync(homedir()); } catch { return; }
  const local = join(home, ".local/bin/claude");
  const versions = join(home, ".local/share/claude/versions");
  for (const candidate of [local, "/usr/local/bin/claude", "/opt/homebrew/bin/claude", "/usr/bin/claude"]) {
    const verified = trustedExecutable(candidate);
    if (!verified) continue;
    const path = verified.file;
    if (path !== candidate && !(candidate === local && dirname(path) === versions &&
        /^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?$/.test(basename(path)))) continue;
    try {
      accessSync(path, constants.X_OK);
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const file = fstatSync(fd);
        if (!file.isFile() || file.mode & 0o6022 || (file.uid !== 0 && file.uid !== process.getuid?.())) continue;
        const magic = Buffer.alloc(4);
        if (readSync(fd, magic, 0, 4, 0) !== 4) continue;
        const native = process.platform === "darwin"
          ? [0xcffaedfe, 0xfeedfacf, 0xcafebabe, 0xcafebabf] : [0x7f454c46];
        if (native.includes(magic.readUInt32BE())) return path;
      } finally { closeSync(fd); }
    } catch { /* Missing, inaccessible or no longer the expected native binary. */ }
  }
}

// Worker labels are optional printable metadata. Never truncate or rewrite route identity.
function workerLabel(value: string): string | undefined {
  return value.trim() && /^(?:[^\p{C}\p{Z}]| ){1,256}$/u.test(value) ? value : undefined;
}

export function dispatchWorker(packaged: boolean, resources: string, root: string): Worker {
  if (packaged) {
    const name = process.platform === "win32" ? "mirage-dispatch.exe" : "mirage-dispatch";
    return {program: join(resources, "dispatch", name), args: []};
  }
  return {
    program: join(root, ".venv", ...(process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"])),
    args: ["-I", join(root, "integrations", "mirage_worker.py")],
  };
}

function validateInput(value: Job) {
  if (!value || !kinds.includes(value.kind) ||
      (value.executor !== undefined && (value.executor !== "claude" || !usesModel(value.kind))) ||
      Object.hasOwn(value, "executable") || Object.hasOwn(value, "args") ||
      typeof value.requestId !== "string" || !uuid.test(value.requestId) ||
      typeof value.text !== "string" || !value.text.trim() || /[\0\ud800-\udfff]/u.test(value.text) || Buffer.byteLength(value.text) > 16384 ||
      (usesModel(value.kind)
        ? typeof value.routeId !== "string" || !digest.test(value.routeId)
        : value.routeId !== undefined)) throw Error("Invalid dispatch request");
}

function task(row: DispatchTask, detail = false, poolMode = false): DispatchTask {
  const validKind = poolMode
    ? typeof row?.kind === "string" && /^[a-z0-9][a-z0-9_.-]{0,63}$/i.test(row.kind)
    : kinds.includes(row?.kind as (typeof kinds)[number]);
  if (!row || typeof row.id !== "string" || !taskId.test(row.id) || !validKind ||
      typeof row.state !== "string" || !Number.isSafeInteger(row.createdAt)) throw Error("Invalid dispatch receipt");
  const {id, kind, state, createdAt, executor, model, slot, provider, route, pool, elapsedMs, reason, inputTokens, outputTokens} = row;
  if ((executor !== undefined && (executor !== "claude" && executor !== "codex" && executor !== "cli")) ||
      [model, slot, provider, route, pool, reason].some(v => v !== undefined && typeof v !== "string") ||
      [elapsedMs, inputTokens, outputTokens].some(v => v !== undefined && (!Number.isSafeInteger(v) || v < 0))) {
    throw Error("Invalid dispatch receipt");
  }
  const summary: DispatchTask = {id, kind, state, createdAt, executor, model, slot, provider, route, pool, elapsedMs, reason, inputTokens, outputTokens};
  if (!detail) return summary;
  const {input, artifact, artifactSha256, events, recovery} = row;
  if ([input, artifact].some(v => v !== undefined && typeof v !== "string") ||
      (artifactSha256 !== undefined && (typeof artifactSha256 !== "string" || !digest.test(artifactSha256))) ||
      (events !== undefined && (!Array.isArray(events) || events.length > 20 ||
        events.some(e => !e || !Number.isSafeInteger(e.at) || typeof e.state !== "string")))) {
    throw Error("Invalid dispatch details");
  }
  const safeRecovery = recovery && typeof recovery === "object" &&
    typeof recovery.category === "string" && typeof recovery.action === "string" && typeof recovery.hint === "string"
    ? { category: recovery.category, action: recovery.action, hint: recovery.hint } : undefined;
  return {...summary, input, artifact, artifactSha256, events: events?.map(({at, state}) => ({at, state})), recovery: safeRecovery};
}

// Keep the worker out of the renderer, remote admin API, and existing user project directories.
// Explicitly deny inherited credentials, Python startup flags and provider configuration.
function workerEnv(directory: string, mirageDataDir?: string) {
  const env: NodeJS.ProcessEnv = {
    HOME: directory, USERPROFILE: directory, PYTHONUTF8: "1", AGENT_DISPATCH_RESEARCH: "off",
    LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8",
    ...(mirageDataDir ? { MIRAGE_DATA_DIR: mirageDataDir } : {}),
  };
  for (const key of ["SystemRoot","WINDIR","TEMP","TMP","TMPDIR","SystemDrive"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

export class DesktopDispatch implements DispatchAPI {
  private readonly running = new Set<ChildProcess>();
  private readonly listeners = new Set<() => void>();
  private readonly edits = new Set<string>();
  private readonly submissions = new Map<string, {fingerprint: string; result: Promise<DispatchTask>}>();
  private statusProbe?: Promise<{version: string; protocol: number}>;
  private models = 0;
  private readonly dir: string;
  private readonly poolDir: string;
  private closed = false;

  constructor(private worker: Worker, userData: string, private readonly dataDir: string, private gateway: Gateway,
              private activity: () => void = () => {}) {
    this.dir = join(userData, "dispatch", createHash("sha256").update(dataDir).digest("hex"));
    this.poolDir = join(dataDir, "dispatch-project");
  }
  private jobs = 0;
  get active() { return this.jobs; }

  onChange(listener: () => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  private changed(receipt: DispatchTask) {
    for (const listener of this.listeners) {
      try { listener(); } catch { /* A closing deck cannot invalidate a completed task. */ }
    }
    return receipt;
  }

  private async call<T>(op: string, fields: Record<string, unknown> = {}, usePool = false): Promise<T> {
    const job = op === "run" || op === "review" || op === "cancel";
    if (this.closed || this.running.size >= maxWorkers || (job && this.jobs >= maxWrites)) throw Error("Dispatch busy");
    const targetDir = usePool ? this.poolDir : this.dir;
    try {
      const dirs = usePool ? [this.dataDir, this.poolDir] : [join(this.dir, ".."), this.dir];
      for (const path of dirs) {
        mkdirSync(path, { recursive: true, mode: 0o700 });
        privateDispatchDirectory(path);
      }
      const canonicalTarget = privateDispatchDirectory(targetDir);
      const canonicalData = usePool ? privateDispatchDirectory(this.dataDir) : undefined;
      if (canonicalData && canonicalTarget !== join(canonicalData, "dispatch-project")) throw Error();
      const db = join(canonicalTarget, usePool ? "jobs.sqlite3" : "mirage-dispatch.sqlite3");
      const reply = await new Promise<string>((resolve, reject) => {
        const child = execFile(this.worker.program, this.worker.args,
          { cwd: canonicalTarget, env: workerEnv(this.dir, canonicalData), windowsHide: true,
            timeout: op === "run" ? 110_000 : 20_000, maxBuffer: 1_048_576, encoding: "utf8" },
          (err, result) => err ? reject(Error()) : resolve(result));
        this.running.add(child);
        child.once("close", () => {
          this.running.delete(child);
          if (job) { this.jobs--; this.activity(); }
        });
        if (job) { this.jobs++; this.activity(); }
        child.stdin?.on("error", () => { child.kill(); reject(Error()); });
        child.stdin?.end(JSON.stringify({ op, db, ...fields }));
      });
      const envelope = JSON.parse(reply);
      if (envelope?.ok === true) return envelope.result;
    } catch { /* Do not expose worker stderr, DB path or the request to the UI. */ }
    throw Error("Dispatch operation failed");
  }

  async demo(scenario: unknown) {
    if (scenario !== "ok" && scenario !== "recover" && scenario !== "exhausted") throw new Error("Invalid scenario");
    const result = await this.call<{outcome:"accepted"|"failed"; attempts:string[]}>("demo", {scenario});
    if (!["accepted","failed"].includes(result.outcome) || !Array.isArray(result.attempts)
      || result.attempts.length < 1 || result.attempts.length > 2
      || result.attempts.some(v => !["missing_artifact","verified"].includes(v))) throw new Error("Invalid demo receipt");
    return result;
  }

  async status() {
    try {
      // Several panels can mount while a slower worker is starting. Share only the
      // in-flight protocol probe. Each caller still reads the current routes and CLI.
      if (this.closed) throw Error("Dispatch closed");
      this.statusProbe ??= this.call<{version: string; protocol: number}>("status")
        .finally(() => { this.statusProbe = undefined; });
      const {version, protocol} = await this.statusProbe;
      // The headless package version need not change when its desktop bridge changes.
      if (protocol !== 2) return {available:false, incompatible:true, claudeAvailable:false, routes:[]};
      if (!version || typeof version !== "string") throw Error();
      return {available: true, claudeAvailable: !!claudeExecutable(), version, routes: this.gateway.dispatchRoutes()};
    } catch { return { available: false, claudeAvailable: false, routes: [] }; }
  }
  async quality(period: StatsPeriod): Promise<DispatchQuality[]> {
    if (!["day", "week", "month", "year"].includes(period)) throw Error("Invalid reporting period");
    const rows = await this.call<(Omit<DispatchQuality,"routeId"> & {routeKey: string})[]>("quality", statsWindow(period));
    if (!Array.isArray(rows)) throw Error("Invalid dispatch quality");
    const current = new Map(this.gateway.dispatchRoutes().map(r => [this.gateway.dispatchRouteKey(r.id), r.id]));
    return rows.map(row => {
      if (!row || typeof row.routeKey !== "string" || !digest.test(row.routeKey) ||
          !["summarize", "prompt", "review"].includes(row.kind) || !["api", "claude"].includes(row.executor)) {
        throw Error("Invalid dispatch quality");
      }
      const {accepted, rejected, failed, review, uncertain} = row;
      const counts = {accepted, rejected, failed, review, uncertain};
      if (Object.values(counts).some(n => !Number.isSafeInteger(n) || n < 0)) throw Error("Invalid dispatch quality");
      return { routeId: current.get(row.routeKey) ?? "", kind: row.kind, executor: row.executor, ...counts };
    });
  }
  async stats(period: StatsPeriod): Promise<DispatchStats> {
    if (!["day", "week", "month", "year"].includes(period)) throw Error("Invalid reporting period");
    const counts = await this.call<DispatchStats>("stats", statsWindow(period));
    return this.validateStats(counts);
  }
  async overview() {
    type Overview = Omit<Awaited<ReturnType<DispatchAPI["overview"]>>, "routeCount">;
    const fields = statsWindow("day");
    const [desktopResult, poolResult] = await Promise.allSettled([
      this.call<Overview>("overview", fields),
      this.call<Overview>("overview", fields, true),
    ]);
    if (desktopResult.status !== "fulfilled") throw desktopResult.reason;
    const desktop = desktopResult.value;
    if (!desktop || !Number.isSafeInteger(desktop.waiting) || desktop.waiting < 0 ||
        !Array.isArray(desktop.tasks) || desktop.tasks.length > 4) {
      throw Error("Invalid dispatch overview");
    }
    const today = this.validateStats(desktop.today);
    const tasks = desktop.tasks.map(row => task(row));
    let waiting = desktop.waiting;
    if (poolResult.status === "fulfilled") {
      const pool = poolResult.value;
      if (!pool || !Number.isSafeInteger(pool.waiting) || pool.waiting < 0 ||
          !Array.isArray(pool.tasks) || pool.tasks.length > 4) {
        throw Error("Invalid dispatch overview");
      }
      this.validateStats(pool.today);
      waiting += pool.waiting;
    }
    return {today, waiting, tasks, routeCount:this.gateway.dispatchRoutes().length};
  }
  private validateStats(counts: DispatchStats) {
    const {total, count, json, summarize, prompt, reviewText, accepted, review, pending, running, uncertain, other} = counts;
    const result = {total, count, json, summarize, prompt, reviewText, accepted, review, pending, running, uncertain, other};
    if (Object.values(result).some(value => !Number.isSafeInteger(value) || value < 0) ||
        count + json + summarize + prompt + reviewText !== total ||
        accepted + review + pending + running + uncertain + other !== total) throw Error("Invalid dispatch stats");
    return result;
  }
  async list() { return (await this.call<DispatchTask[]>("list")).map(row => task(row)); }
  async page(filter: Parameters<DispatchAPI["page"]>[0], offset: number, id?: string) {
    if (!["all", "active", "review", "accepted", "problems"].includes(filter) ||
        !Number.isSafeInteger(offset) || offset < 0 ||
        (id !== undefined && (typeof id !== "string" || !taskId.test(id)))) throw Error("Invalid dispatch page");
    const result = await this.call<Awaited<ReturnType<DispatchAPI["page"]>>>("page", {filter, offset, id});
    const {items, total, offset: located} = result;
    if (!Array.isArray(items) || items.length > 20 || !Number.isSafeInteger(total) || total < items.length) {
      throw Error("Invalid dispatch page");
    }
    const rows = items.map(row => task(row));
    if (id === undefined) return {items: rows, total};
    // Never turn a stale or malformed lookup into an actionable unrelated receipt.
    if (located === null && !rows.length) return {items: [], total, offset: null};
    if (typeof located !== "number" || !Number.isSafeInteger(located) || located < 0 ||
        located % 20 || located + rows.length > total || !rows.some(row => row.id === id)) {
      throw Error("Invalid dispatch page");
    }
    return {items: rows, total, offset: located};
  }
  async get(id: string) {
    if (typeof id !== "string" || !taskId.test(id)) throw Error("Invalid task");
    return task(await this.call("get", {id}), true);
  }
  private async edit(op: "review" | "cancel", id: string, fields: Record<string, unknown> = {}) {
    if (typeof id !== "string" || !taskId.test(id)) throw Error("Invalid " + op);
    if (this.edits.has(id)) throw Error("Dispatch busy");
    this.edits.add(id);
    try { return this.changed(task(await this.call(op, {id, ...fields}), true)); }
    finally { this.edits.delete(id); }
  }
  async review(id: string, accept: boolean, artifactSha256: string) {
    if (typeof accept !== "boolean" || typeof artifactSha256 !== "string" || !digest.test(artifactSha256)) {
      throw Error("Invalid review");
    }
    return this.edit("review", id, {accept, artifactSha256});
  }
  async cancel(id: string) { return this.edit("cancel", id); }
  async poolPage(filter: Parameters<DispatchAPI["page"]>[0], offset: number, id?: string) {
    if (!["all", "active", "review", "accepted", "problems"].includes(filter) ||
        !Number.isSafeInteger(offset) || offset < 0 ||
        (id !== undefined && (typeof id !== "string" || !taskId.test(id)))) throw Error("Invalid dispatch page");
    const result = await this.call<Awaited<ReturnType<DispatchAPI["page"]>>>("page", {filter, offset, id}, true);
    const {items, total, offset: located} = result;
    if (!Array.isArray(items) || items.length > 20 || !Number.isSafeInteger(total) || total < items.length) {
      throw Error("Invalid dispatch page");
    }
    const rows = items.map(row => task(row, false, true));
    if (id === undefined) return {items: rows, total};
    if (located === null && !rows.length) return {items: [], total, offset: null};
    return {items: rows, total, offset: located};
  }
  async poolGet(id: string) {
    if (typeof id !== "string" || !taskId.test(id)) throw Error("Invalid task");
    return task(await this.call("get", {id}, true), true, true);
  }
  async poolReview(id: string, accept: boolean, artifactSha256: string) {
    if (typeof id !== "string" || !taskId.test(id) || typeof accept !== "boolean" ||
        typeof artifactSha256 !== "string" || !digest.test(artifactSha256)) throw Error("Invalid review");
    return this.changed(task(await this.call("review", {id, accept, artifactSha256}, true), true, true));
  }
  async poolCancel(id: string) {
    if (typeof id !== "string" || !taskId.test(id)) throw Error("Invalid cancel");
    return this.changed(task(await this.call("cancel", {id}, true), true, true));
  }
  async poolReport(days: number): Promise<DispatchPoolReport> {
    const safeDays = typeof days === "number" && Number.isSafeInteger(days) && days >= 1 && days <= 365 ? days : 7;
    return this.call<DispatchPoolReport>("pool_report", { days: safeDays }, true);
  }
  async run(input: Job) {
    validateInput(input);
    const {kind,text,requestId,routeId,executor} = input;
    const fingerprint = createHash("sha256").update(JSON.stringify([kind, text, routeId, executor])).digest("hex");
    const previous = this.submissions.get(requestId);
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw Error("Conflicting dispatch request");
      return previous.result;
    }
    const model = usesModel(kind);
    if (this.closed || this.running.size >= maxWorkers || this.jobs >= maxWrites || (model && this.models >= 3)) {
      throw Error("Dispatch busy");
    }
    if (model) this.models++;
    const result = this.submit({kind, text, requestId, executor}, routeId);
    this.submissions.set(requestId, {fingerprint, result});
    try { return this.changed(await result); }
    finally {
      if (model) this.models--;
      this.submissions.delete(requestId);
    }
  }
  private async submit(fields: Omit<Job, "routeId">, routeId?: string) {
    if (!routeId) return task(await this.call("run", fields), true);
    // The grant has one use. Never forward a URL or key supplied by the renderer.
    const route = this.gateway.dispatchRoutes().find(item => item.id === routeId);
    if (!route || route.blocked) throw Error("Dispatch route changed");
    const routeKey = this.gateway.dispatchRouteKey(route.id);
    if (!digest.test(routeKey)) throw Error("Dispatch route changed");
    const executable = fields.executor === "claude" ? claudeExecutable() : undefined;
    if (fields.executor === "claude" && !executable) throw Error("Claude Code unavailable");
    let grant: ReturnType<Gateway["openDispatch"]>;
    try { grant = executable ? this.gateway.openDispatch(routeId, "claude") : this.gateway.openDispatch(routeId); }
    catch { throw Error("Dispatch route changed"); }
    try {
      const {endpoint, key, model} = grant;
      if (route.model !== model) throw Error("Dispatch route changed");
      const slot = workerLabel(route.slot);
      const provider = workerLabel(route.provider);
      const receipt = task(await this.call("run", {...fields, endpoint, key, model, slot, provider, routeKey, executable}), true);
      if (receipt.executor !== fields.executor) throw Error("Invalid dispatch executor");
      return receipt;
    } finally {
      grant.close();
    }
  }
  close() {
    this.closed = true;
    this.listeners.clear();
    for (const worker of this.running) worker.kill();
  }
}
