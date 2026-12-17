import { oldBundleVersion } from "./legacy.js";
import { createCipheriv, createDecipheriv, randomBytes, scrypt } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";

const MAX_BYTES = 8 * 1024 * 1024;
const version = "dispatch-config-v1";
function derive(pass: string, salt: Buffer) {
  if (typeof pass !== "string" || pass.trim().length < 12 || pass.length > 1024)
    throw Error("Invalid passphrase length");
  return new Promise<Buffer>((resolve, reject) =>
    scrypt(pass, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (err, key) =>
      err ? reject(err) : resolve(key),
    ),
  );
}
export function encrypt(value: unknown, key: Buffer, context: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(context));
  const data = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64");
}
export function decrypt(data: string, key: Buffer, context: string): unknown {
  const raw = Buffer.from(data, "base64");
  if (raw.length <= 28 || raw.toString("base64") !== data) throw Error("Invalid envelope");
  const cipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  cipher.setAAD(Buffer.from(context));
  cipher.setAuthTag(raw.subarray(12, 28));
  return JSON.parse(Buffer.concat([cipher.update(raw.subarray(28)), cipher.final()]).toString("utf8"));
}
export async function sealBundle(bundle: unknown, passphrase: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(passphrase, salt);
  try {
    const result = JSON.stringify({
      version,
      salt: salt.toString("hex"),
      payload: encrypt(bundle, key, version),
    });
    if (result.length > MAX_BYTES) throw Error("Bundle too large");
    return result;
  } finally {
    key.fill(0);
  }
}
export async function openBundle(envelope: string, passphrase: string): Promise<unknown> {
  if (typeof envelope !== "string" || envelope.length > MAX_BYTES) throw Error("Invalid bundle");
  const obj = JSON.parse(envelope);
  if (
    (obj?.version !== version && obj?.version !== oldBundleVersion) ||
    typeof obj.salt !== "string" ||
    !/^[0-9a-f]{32}$/.test(obj.salt) ||
    typeof obj.payload !== "string" ||
    Object.keys(obj).length !== 3
  )
    throw Error("Invalid bundle");
  const key = await derive(passphrase, Buffer.from(obj.salt, "hex"));
  try {
    return decrypt(obj.payload, key, obj.version);
  } finally {
    key.fill(0);
  }
}
export async function limitedText(response: Response, limit = MAX_BYTES) {
  if (!response.body) throw Error("Empty response");
  const reader = response.body.getReader();
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) throw Error("Response too large");
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export interface SyncTarget {
  url: string;
  user: string;
  password: string;
}
export class SyncConflict extends Error {}
export class SyncMissing extends Error {}
/** A write may have reached the remote server. Do not retry it automatically. */
export class SyncUnverified extends Error {}
export function safeOrigin(value: string) {
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    )
  )
    throw Error("HTTPS required");
  return url;
}
const strong = /^"[\x21\x23-\x7e\x80-\xff]{1,500}"$/;
export async function webdav(
  dest: SyncTarget,
  upload?: { etag: string; content: string },
  transport = fetch,
) {
  const url = safeOrigin(dest.url);
  if (
    url.search ||
    url.hash ||
    url.pathname.endsWith("/") ||
    typeof dest.user !== "string" ||
    typeof dest.password !== "string" ||
    dest.user.includes(":")
  )
    throw Error("Invalid WebDAV target");
  const headers = new Headers({ "Cache-Control": "no-cache" });
  if (dest.user)
    headers.set("Authorization", "Basic " + Buffer.from(dest.user + ":" + dest.password).toString("base64"));
  const signal = AbortSignal.timeout(15000);
  const options = { headers, redirect: "error", cache: "no-store", signal } as const;
  async function checked(res: Response) {
    if (res.ok) return res;
    await res.body?.cancel();
    if (res.status === 412 || res.status === 409) throw new SyncConflict("Remote revision changed");
    throw Error("WebDAV request failed");
  }
  async function read() {
    const res = await transport(url.href, { ...options, method: "GET" });
    if (res.status === 404) {
      await res.body?.cancel();
      throw new SyncMissing("Remote file not found");
    }
    await checked(res);
    if (res.status !== 200) {
      await res.body?.cancel();
      throw Error("Incomplete WebDAV response");
    }
    return { etag: res.headers.get("etag") || "", content: await limitedText(res) };
  }
  if (!upload) {
    const result = await read();
    if (!strong.test(result.etag)) throw Error("Missing strong ETag");
    return result;
  }
  if (upload.etag !== "" && !strong.test(upload.etag)) throw Error("Invalid validator");
  const conditional = new Headers(headers);
  if (upload.etag) conditional.set("If-Match", upload.etag);
  else conditional.set("If-None-Match", "*");
  conditional.set("Content-Type", "application/json");
  const put = await transport(url.href, {
    ...options,
    method: "PUT",
    headers: conditional,
    body: upload.content,
  }).catch(() => {
    throw new SyncUnverified("WebDAV write not confirmed");
  });
  await checked(put);
  const etag = put.headers.get("etag") || "";
  await put.body?.cancel();
  if (strong.test(etag) && etag !== upload.etag) return { etag, content: upload.content };

  // Apache mod_dav may omit the PUT validator, and mark a new file's GET
  // validator weak for the first second. Never retry PUT or promote a weak tag.
  try {
    for (const delay of [0, 1100, 1100]) {
      if (delay) await wait(delay, undefined, { signal });
      const current = await read();
      if (current.content !== upload.content) throw new SyncConflict("Remote content changed");
      if (strong.test(current.etag) && current.etag !== upload.etag) return current;
      if (!current.etag.startsWith("W/")) break;
    }
  } catch (error) {
    if (error instanceof SyncConflict) throw error;
  }
  throw new SyncUnverified("Could not verify WebDAV write");
}
