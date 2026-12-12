import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { offerReport, pullPeer } from "./research-channel.js";
import { deliveryPolicy, ResearchStore, WEEK } from "./research.js";
import type { DeliveryAction, ResearchDelivery, ResearchInbox, ResearchStatus } from "./research-types.js";

const interval = 15 * 60_000;
interface Pair {
  role: "receiver" | "sender";
  receiver: string;
  peer?: string;
  key: string;
  binding: string;
}

function privatePath(path: string, directory: boolean) {
  const f = lstatSync(path);
  return f.uid === process.getuid?.() && !(f.mode & 0o077) &&
    (directory ? f.isDirectory() : f.isFile() && f.nlink === 1);
}

// Installed separately by the owner. A configuration import cannot supply a
// destination, enroll a device, read the shared key or start a network job.
export function readPair(dir: string): Pair | undefined {
  try {
    const file = join(dir, "pair.json");
    if (!privatePath(dir, true) || !privatePath(file, false) || lstatSync(file).size > 1024) return;
    const {role,receiver,peer,key} = JSON.parse(readFileSync(file, "utf8"));
    if ((role !== "receiver" && role !== "sender") ||
        typeof receiver !== "string" || !/^[\p{L}0-9 _.-]{1,48}$/u.test(receiver) ||
        typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key) ||
        (role === "sender" ? peer !== undefined : typeof peer !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(peer))) return;
    const binding = createHash("sha256").update(JSON.stringify([role,receiver,peer,key,deliveryPolicy])).digest("hex");
    return { role, receiver, peer, key, binding };
  } catch { return; }
}

// Only run the fixed, separately provisioned Feedback Lab receiver. Sensitive
// material never appears in argv. The receipt binds the exact bytes persisted.
export async function runInbox(dir: string, action: "status" | "clear" | "ingest", json?: string): Promise<ResearchInbox> {
  const receiver = join(dir, "receiver");
  const script = join(receiver, "ingest.py");
  if (!privatePath(receiver, true) || !privatePath(script, false)) throw Error("Receiver unavailable");
  const raw = await new Promise<string>((resolve, reject) => {
    const child = execFile(join(receiver,"venv/bin/python"), ["-I",script,action],
      { timeout: 10_000, maxBuffer: 4096, encoding: "utf8" },
      (error, output) => error ? reject(Error("Inbox error")) : resolve(output));
    child.stdin?.on("error", () => reject(Error("Inbox unavailable")));
    child.stdin?.end(json);
  });
  const { ok, digest, hasReports, decision, period, shareByBand } = JSON.parse(raw);
  const week = Math.floor(Date.now() / WEEK);
  if (ok !== true || (action === "ingest" && (!json || digest !== createHash("sha256").update(json).digest("hex"))) ||
      typeof hasReports !== "boolean" || (hasReports
        ? !Number.isSafeInteger(period) || period < week - 4 || period >= week : period !== null) ||
      !(hasReports ? ["insufficient_evidence", "investigate_only"].includes(decision) : decision === "empty") ||
      !shareByBand || typeof shareByBand !== "object" || Array.isArray(shareByBand)) throw Error("Invalid receipt");
  const bands = ["0-19%", "20-39%", "40-59%", "60-79%", "80-99%", "suppressed"];
  if (Object.entries(shareByBand).some(([k,v]) => decision !== "investigate_only" || !bands.includes(k) ||
      typeof v !== "string" || !bands.includes(v))) throw Error("Invalid bands");
  return {hasReports, decision, period, shareByBand};
}

export class ResearchLink {
  private timer?: NodeJS.Timeout;
  private server?: Server;
  private sockets = new Set<Socket>();
  private inFlight?: Promise<void>;
  private cancel?: AbortController;
  private checkedAt?: number;
  private failure = false;
  private inbox?: ResearchInbox;
  private stopped = false;

  constructor(private dir: string, private store: ResearchStore, private pair?: Pair) {}

  private active() {
    return !this.stopped && !!this.pair && readPair(this.dir)?.binding === this.pair.binding && !!this.store.deliveryGrant();
  }

  private listen() {
    if (this.server || !this.pair || !this.active()) return;
    const path = join(this.dir, "pair.sock");
    if (existsSync(path)) {
      // A prior process can leave an orphaned socket. The desktop is single-instance.
      if (!lstatSync(path).isSocket()) throw Error("Unexpected socket path");
      unlinkSync(path);
    }
    const key = this.pair.key;
    const server = createServer(socket => {
      this.sockets.add(socket);
      socket.once("close", () => this.sockets.delete(socket));
      socket.on("error", () => socket.destroy());
      socket.setTimeout(15_000, () => socket.destroy());
      try {
        if (!this.active()) return socket.destroy();
      } catch { return socket.destroy(); }
      void offerReport({input:socket, output:socket}, key, this.store).then(() => {
        this.checkedAt = Date.now();
        this.failure = false;
        socket.end();
      }).catch(() => { if (!socket.destroyed) this.failure = true; socket.destroy(); });
    });
    server.maxConnections = 2;
    server.on("error", () => {
      if (this.server === server) { this.failure = true; this.server = undefined; }
    });
    this.server = server;
    server.listen(path);
  }

  status(): ResearchStatus {
    const local = this.store.status();
    if (!this.pair) return local;
    const { role,receiver,peer } = this.pair;
    const info: ResearchDelivery = { role, receiver, peer, enabled: false, state: "off" };
    try {
      const grant = this.store.deliveryGrant();
      if (local.state === "unavailable" || readPair(this.dir)?.binding !== this.pair.binding) throw Error();
      if (grant) {
        info.enabled = true;
        info.nextAt = grant.nextAt;
        info.sentAt = grant.sentAt;
        info.checkedAt = this.checkedAt;
        const stale = this.checkedAt && Date.now() - this.checkedAt > interval * 2;
        info.state = this.failure || stale ? "retry" : grant.sentAt && grant.sentAt >= Math.floor(Date.now()/WEEK)*WEEK
          ? "sent" : this.checkedAt ? "connected" : "waiting";
      }
      if (role === "receiver" && this.inbox &&
          (this.inbox.period === null || this.inbox.period >= Math.floor(Date.now()/WEEK) - 4)) info.inbox = this.inbox;
    } catch { info.state = "unavailable"; }
    return { ...local, delivery: info };
  }

  private stopIO() {
    this.cancel?.abort();
    this.server?.close();
    this.server = undefined;
    for (const socket of this.sockets) socket.destroy();
    this.failure = false;
    this.checkedAt = undefined;
  }

  private async collect(signal: AbortSignal) {
    if (!this.pair || this.pair.role !== "receiver") return;
    const assertActive = () => { if (signal.aborted || !this.active()) throw Error("Stopped"); };
    const receive = async (json: string) => {
      assertActive();
      this.inbox = await runInbox(this.dir, "ingest", json);
      assertActive();
    };
    this.inbox = await runInbox(this.dir, "status").catch(error => { this.inbox = undefined; throw error; });
    assertActive();
    const local = this.store.handoff();
    if (local) {
      await receive(local.json);
      if (!this.store.handoff(local.sha256)) throw Error("Stale local handoff");
    }
    await pullPeer(this.dir, this.pair.key, receive, signal);
    assertActive();
    this.checkedAt = Date.now();
    this.failure = false;
  }

  private async tick() {
    if (!this.pair || this.stopped) return;
    if (this.inFlight) return this.inFlight;
    const controller = new AbortController();
    this.cancel = controller;
    this.inFlight = (async () => {
      if (!this.active()) {
        this.stopIO();
        if (this.pair?.role === "receiver") this.inbox = await runInbox(this.dir, "status");
      } else if (this.pair?.role === "sender") this.listen();
      else await this.collect(controller.signal);
    })().catch(() => {
      if (!controller.signal.aborted) this.failure = true;
    }).finally(() => { this.inFlight = undefined; });
    return this.inFlight;
  }

  start() {
    if (!this.pair) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), interval);
    this.timer.unref();
  }

  chooseStudy(enabled: boolean) {
    if (!enabled) this.stopIO();
    this.store.choose(enabled);
    return this.status();
  }

  async change(action: DeliveryAction) {
    if (!this.pair || this.stopped) throw Error("No pairing");
    if (action === "disable") {
      this.stopIO();
      this.store.chooseDelivery(false);
    } else if (action === "enable") {
      if (readPair(this.dir)?.binding !== this.pair.binding) throw Error("Pairing changed");
      this.store.chooseDelivery(true);
      await this.inFlight;
      await this.tick();
    } else if (action === "sync" && this.pair.role === "receiver" && this.active()) {
      await this.tick();
    } else if (action === "clear" && this.pair.role === "receiver") {
      await this.inFlight;
      this.inbox = await runInbox(this.dir, "clear");
    } else throw Error("Unsupported change");
    return this.status();
  }

  close() {
    this.stopped = true;
    clearInterval(this.timer);
    this.stopIO();
  }
}
