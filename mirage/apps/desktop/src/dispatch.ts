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
  if (!value || !["count", "json", "summarize"].includes(value.kind) ||
      typeof value.requestId !== "string" || !uuid.test(value.requestId) ||
      typeof value.text !== "string" || !value.text.trim() || /[\0\ud800-\udfff]/u.test(value.text) || Buffer.byteLength(value.text) > 16384 ||
      (value.kind === "summarize"
        ? typeof value.routeId !== "string" || !/^[a-f0-9]{64}$/.test(value.routeId)
        : value.routeId !== undefined)) throw Error("Invalid dispatch request");
}

function task(input: DispatchTask): DispatchTask {
  if (!input || !taskId.test(input.id) || !["count", "json", "summarize"].includes(input.kind) ||
      typeof input.state !== "string" || !Number.isSafeInteger(input.createdAt)) throw Error("Invalid dispatch receipt");
  const {id, kind, state, createdAt, artifact, model, reason, inputTokens, outputTokens} = input;
  return {id, kind, state, createdAt, artifact, model, reason, inputTokens, outputTokens};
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
  private readonly dir: string;
  private closed = false;

  constructor(private worker: Worker, userData: string, dataDir: string, private gateway: Gateway,
              private activity: () => void = () => {}) {
    this.dir = join(userData, "dispatch", createHash("sha256").update(dataDir).digest("hex"));
  }
  private jobs = 0;
  get active() { return this.jobs; }

  private async call<T>(op: string, fields: Record<string, unknown> = {}): Promise<T> {
    if (this.closed || this.running.size >= 8) throw Error("Dispatch busy");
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
        const job = op === "run" || op === "review";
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
    const {total, count, json, summarize, accepted, review, pending, running, uncertain, other} = counts;
    const result = {total, count, json, summarize, accepted, review, pending, running, uncertain, other};
    if (Object.values(result).some(value => !Number.isSafeInteger(value) || value < 0) ||
        count + json + summarize !== total ||
        accepted + review + pending + running + uncertain + other !== total) throw Error("Invalid dispatch stats");
    return result;
  }
  async list() { return (await this.call<DispatchTask[]>("list")).map(task); }
  async get(id: string) {
    if (typeof id !== "string" || !taskId.test(id)) throw Error("Invalid task");
    return task(await this.call("get", {id}));
  }
  async review(id: string, accept: boolean) {
    if (typeof id !== "string" || !taskId.test(id) || typeof accept !== "boolean") throw Error("Invalid review");
    return task(await this.call("review", {id, accept}));
  }
  async run(input: Job) {
    validateInput(input);
    const {kind,text,requestId,routeId} = input;
    const fields = {kind,text,requestId};
    if (kind !== "summarize") return task(await this.call("run",fields));
    // The grant has one use. Never forward a URL or key supplied by the renderer.
    let grant: ReturnType<Gateway["openDispatch"]>;
    try { grant = this.gateway.openDispatch(routeId!); }
    catch { throw Error("Dispatch route changed"); }
    try {
      const {endpoint, key, model} = grant;
      return task(await this.call("run", {...fields, endpoint, key, model}));
    } finally {
      grant.close();
    }
  }
  close() {
    this.closed = true;
    for (const worker of this.running) worker.kill();
  }
}
