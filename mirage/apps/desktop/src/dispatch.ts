import { execFile, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { statsWindow, type DispatchAPI, type DispatchRoute, type DispatchTask, type DispatchStats, type StatsPeriod } from "@agy-mirage/core";

type Gateway = {
  dispatchRoutes(): DispatchRoute[];
  openDispatch(id: string): { endpoint: string; key: string; model: string; close(): void };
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
      typeof value.requestId !== "string" || !uuid.test(value.requestId) ||
      typeof value.text !== "string" || !value.text.trim() || /[\0\ud800-\udfff]/u.test(value.text) || Buffer.byteLength(value.text) > 16384 ||
      (usesModel(value.kind)
        ? typeof value.routeId !== "string" || !digest.test(value.routeId)
        : value.routeId !== undefined)) throw Error("Invalid dispatch request");
}

function task(row: DispatchTask, detail = false): DispatchTask {
  if (!row || typeof row.id !== "string" || !taskId.test(row.id) || !kinds.includes(row.kind) ||
      typeof row.state !== "string" || !Number.isSafeInteger(row.createdAt)) throw Error("Invalid dispatch receipt");
  const {id, kind, state, createdAt, model, slot, provider, reason, inputTokens, outputTokens} = row;
  if ([model, slot, provider, reason].some(v => v !== undefined && typeof v !== "string") ||
      [inputTokens, outputTokens].some(v => v !== undefined && (!Number.isSafeInteger(v) || v < 0))) {
    throw Error("Invalid dispatch receipt");
  }
  const summary = {id, kind, state, createdAt, model, slot, provider, reason, inputTokens, outputTokens};
  if (!detail) return summary;
  const {input, artifact, artifactSha256, events} = row;
  if ([input, artifact].some(v => v !== undefined && typeof v !== "string") ||
      (artifactSha256 !== undefined && (typeof artifactSha256 !== "string" || !digest.test(artifactSha256))) ||
      (events !== undefined && (!Array.isArray(events) || events.length > 20 ||
        events.some(e => !e || !Number.isSafeInteger(e.at) || typeof e.state !== "string")))) {
    throw Error("Invalid dispatch details");
  }
  return {...summary, input, artifact, artifactSha256, events: events?.map(({at, state}) => ({at, state}))};
}

// Keep the worker out of the renderer, remote admin API, and existing user project directories.
// Explicitly deny inherited credentials, Python startup flags and provider configuration.
function workerEnv(directory: string) {
  const env: NodeJS.ProcessEnv = {
    HOME: directory, USERPROFILE: directory, PYTHONUTF8: "1", AGENT_DISPATCH_RESEARCH: "off",
    LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8",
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
  private models = 0;
  private readonly dir: string;
  private closed = false;

  constructor(private worker: Worker, userData: string, dataDir: string, private gateway: Gateway,
              private activity: () => void = () => {}) {
    this.dir = join(userData, "dispatch", createHash("sha256").update(dataDir).digest("hex"));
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

  private async call<T>(op: string, fields: Record<string, unknown> = {}): Promise<T> {
    const job = op === "run" || op === "review" || op === "cancel";
    if (this.closed || this.running.size >= maxWorkers || (job && this.jobs >= maxWrites)) throw Error("Dispatch busy");
    const db = join(this.dir, "mirage-dispatch.sqlite3");
    try {
      for (const path of [join(this.dir, ".."), this.dir]) {
        mkdirSync(path, { recursive: true, mode: 0o700 });
        const info = lstatSync(path);
        if (!info.isDirectory() || (process.platform !== "win32" &&
            (info.uid !== process.getuid?.() || info.mode & 0o077))) throw Error();
      }
      const reply = await new Promise<string>((resolve, reject) => {
        const child = execFile(this.worker.program, this.worker.args,
          { cwd: this.dir, env: workerEnv(this.dir), windowsHide: true, timeout: op === "run" ? 110_000 : 20_000,
            maxBuffer: 1_048_576, encoding: "utf8" },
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

  async status() {
    try {
      const {version} = await this.call<{version: string}>("status");
      if (!version || typeof version !== "string") throw Error();
      return {available: true, version, routes: this.gateway.dispatchRoutes()};
    } catch { return { available: false, routes: [] }; }
  }
  async stats(period: StatsPeriod): Promise<DispatchStats> {
    if (!["day", "week", "month", "year"].includes(period)) throw Error("Invalid reporting period");
    const counts = await this.call<DispatchStats>("stats", statsWindow(period));
    return this.validateStats(counts);
  }
  async overview() {
    const {today, waiting, tasks} = await this.call<Omit<Awaited<ReturnType<DispatchAPI["overview"]>>, "routeCount">>(
      "overview", statsWindow("day"),
    );
    if (!Number.isSafeInteger(waiting) || waiting < 0 || !Array.isArray(tasks) || tasks.length > 4) {
      throw Error("Invalid dispatch overview");
    }
    return {today:this.validateStats(today), waiting, tasks:tasks.map(row => task(row)),
      routeCount:this.gateway.dispatchRoutes().length};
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
  async page(filter: Parameters<DispatchAPI["page"]>[0], offset: number) {
    if (!["all", "active", "review", "accepted", "problems"].includes(filter) ||
        !Number.isSafeInteger(offset) || offset < 0) throw Error("Invalid dispatch page");
    const {items, total} = await this.call<{items: DispatchTask[]; total: number}>("page", {filter, offset});
    if (!Array.isArray(items) || items.length > 20 || !Number.isSafeInteger(total) || total < items.length) {
      throw Error("Invalid dispatch page");
    }
    return {items: items.map(row => task(row)), total};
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
  async run(input: Job) {
    validateInput(input);
    const {kind,text,requestId,routeId} = input;
    const fingerprint = createHash("sha256").update(JSON.stringify([kind, text, routeId])).digest("hex");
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
    const result = this.submit({kind, text, requestId}, routeId);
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
    if (!route) throw Error("Dispatch route changed");
    let grant: ReturnType<Gateway["openDispatch"]>;
    try { grant = this.gateway.openDispatch(routeId); }
    catch { throw Error("Dispatch route changed"); }
    try {
      const {endpoint, key, model} = grant;
      if (route.model !== model) throw Error("Dispatch route changed");
      const slot = workerLabel(route.slot);
      const provider = workerLabel(route.provider);
      return task(await this.call("run", {...fields, endpoint, key, model, slot, provider}), true);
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
