// No TCP listener. SSH only carries an authenticated, bounded exchange between
// two already paired desktop processes. The peer never opens the research DB.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { lstatSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { deliveryPolicy, WEEK, type ResearchStore } from "./research.js";

export interface Pipe {
  input: Readable;
  output: Writable;
}

async function* messages(input: Readable) {
  let pending = "";
  for await (const chunk of input.iterator({ destroyOnReturn: false })) {
    pending += chunk.toString("utf8");
    if (pending.length > 2048 || /[^\x20-\x7e\n]/.test(pending)) throw Error("Bad message");
    const end = pending.indexOf("\n");
    if (end !== -1) {
      if (end !== pending.length - 1) throw Error("Unexpected message");
      yield pending.slice(0, end);
      pending = "";
    }
  }
  throw Error("Disconnected");
}

function channel({ input, output }: Pipe, key: string, period: number) {
  const reader = messages(input);
  const tag = (nonce: string, body: string) =>
    createHmac("sha256", Buffer.from(key, "hex")).update([deliveryPolicy,period,nonce,body].join(":")).digest("hex");
  return {
    send(nonce: string, body: string) {
      if (!output.writable) throw Error("Disconnected");
      output.write(tag(nonce, body) + " " + body + "\n");
    },
    async expect(nonce: string, verb: string): Promise<string> {
      const line = (await reader.next()).value;
      if (!line || !/^[a-f0-9]{64} /.test(line)) throw Error("Bad envelope");
      const body = line.slice(65);
      if (!timingSafeEqual(Buffer.from(line.slice(0,64)), Buffer.from(tag(nonce, body))) ||
          !body.startsWith(verb + " ")) throw Error("Unpaired");
      return body.slice(verb.length + 1);
    },
  };
}

export async function offerReport(pipe: Pipe, key: string, store: ResearchStore) {
  const { send, expect } = channel(pipe, key, Math.floor(Date.now() / WEEK));
  const challenge = randomBytes(32).toString("hex");
  send("", "hello " + challenge);
  const client = await expect(challenge, "pull");
  if (!/^[a-f0-9]{64}$/.test(client) || !store.deliveryGrant()) throw Error("No grant");
  const nonce = challenge + client;
  const report = store.handoff();
  send(nonce, "report " + (report?.json ?? "-"));
  const receipt = await expect(nonce, "stored");
  if (receipt !== (report?.sha256 ?? "-") || !store.deliveryGrant()) throw Error("Stale receipt");
  if (report && !store.handoff(receipt)) throw Error("Receipt mismatch");
  send(nonce, "done " + receipt);
}

export async function acceptReport(pipe: Pipe, key: string, receive: (json: string) => Promise<void>, active: () => boolean) {
  const { send, expect } = channel(pipe, key, Math.floor(Date.now() / WEEK));
  const challenge = await expect("", "hello");
  if (!/^[a-f0-9]{64}$/.test(challenge) || !active()) throw Error("No grant");
  const client = randomBytes(32).toString("hex");
  send(challenge, "pull " + client);
  const nonce = challenge + client;
  const json = await expect(nonce, "report");
  if (!active() || json.length > 1024) throw Error("Rejected report");
  if (json !== "-") await receive(json);
  if (!active()) throw Error("Revoked");
  const receipt = json === "-" ? "-" : createHash("sha256").update(json).digest("hex");
  send(nonce, "stored " + receipt);
  if (await expect(nonce, "done") !== receipt) throw Error("Incomplete handoff");
}

// The owner provisions a private, socket-activated SSH transport with a
// fixed peer and command. The renderer cannot choose a host or shell command.
export async function pullPeer(dir: string, key: string, receive: (json: string) => Promise<void>, signal: AbortSignal) {
  const path = join(dir, "receiver", "collect.sock");
  const file = lstatSync(path);
  if (!file.isSocket() || file.uid !== process.getuid?.() || (file.mode & 0o077) || signal.aborted)
    throw Error("Receiver transport unavailable");
  const socket = createConnection({ path, signal });
  socket.setTimeout(20_000, () => socket.destroy());
  try {
    await acceptReport({input: socket, output: socket}, key, receive, () => !signal.aborted);
  } finally {
    socket.destroy();
  }
}
