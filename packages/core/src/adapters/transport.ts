import { execFileSync } from "node:child_process";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as netConnect } from "node:net";
import { connect as tlsConnect } from "node:tls";
import type { NetworkMode } from "../types.js";

export interface NetworkAdvice {
  recommended?: "direct" | "system-proxy";
  directOk: boolean;
  directMs?: number;
  proxyOk: boolean;
  proxyMs?: number;
  reason: "direct_unreachable" | "proxy_unreachable" | "direct_faster" | "proxy_faster" | "comparable" | "both_unreachable";
}

let cachedProxy: { value: string | undefined; at: number } | undefined;
const PROXY_CACHE_MS = 10_000;

export function detectSystemProxy(forceRefresh = false): string | undefined {
  const now = Date.now();
  if (!forceRefresh && cachedProxy && now - cachedProxy.at < PROXY_CACHE_MS) {
    return cachedProxy.value;
  }
  let detected =
    process.env.HTTPS_PROXY?.trim() ||
    process.env.https_proxy?.trim() ||
    process.env.HTTP_PROXY?.trim() ||
    process.env.http_proxy?.trim() ||
    undefined;
  if (!detected) {
    const allProxy = process.env.ALL_PROXY?.trim() || process.env.all_proxy?.trim();
    if (allProxy && /^https?:\/\//i.test(allProxy)) detected = allProxy;
  }

  if (!detected && process.platform === "darwin") {
    try {
      const out = execFileSync("scutil", ["--proxy"], { encoding: "utf8", timeout: 1500 });
      const httpsEnabled = /^\s*HTTPSEnable\s*:\s*1\b/m.test(out);
      const httpEnabled = /^\s*HTTPEnable\s*:\s*1\b/m.test(out);
      const host = httpsEnabled
        ? /^\s*HTTPSProxy\s*:\s*(\S+)/m.exec(out)?.[1]
        : httpEnabled
          ? /^\s*HTTPProxy\s*:\s*(\S+)/m.exec(out)?.[1]
          : undefined;
      const port = httpsEnabled
        ? /^\s*HTTPSPort\s*:\s*(\d+)/m.exec(out)?.[1]
        : httpEnabled
          ? /^\s*HTTPPort\s*:\s*(\d+)/m.exec(out)?.[1]
          : undefined;
      if (host && port) {
        detected = `http://${host}:${port}`;
      }
    } catch {
      // Best-effort read-only macOS system proxy detection.
    }
  } else if (!detected && process.platform === "win32") {
    try {
      const out = execFileSync(
        "reg",
        ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
        { encoding: "utf8", timeout: 1500 },
      );
      if (/ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(out)) {
        const rawServer = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(out)?.[1]?.trim();
        if (rawServer) {
          const httpsEntry = /(?:^|;)https=([^;]+)/i.exec(rawServer)?.[1]?.trim();
          const httpEntry = /(?:^|;)http=([^;]+)/i.exec(rawServer)?.[1]?.trim();
          const chosen = httpsEntry || httpEntry || (!rawServer.includes("=") ? rawServer : undefined);
          if (chosen) {
            detected = /^https?:\/\//i.test(chosen) ? chosen : `http://${chosen}`;
          }
        }
      }
    } catch {
      // Best-effort read-only Windows system proxy detection.
    }
  }

  cachedProxy = { value: detected, at: now };
  return detected;
}

function isLoopback(url: URL): boolean {
  const h = url.hostname.toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

function toNodeHeaders(headers?: RequestInit["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  new Headers(headers).forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

function incomingToResponse(res: IncomingMessage, signal?: AbortSignal | null): Response {
  const status = res.statusCode ?? 502;
  const headers = new Headers();
  for (const [k, v] of Object.entries(res.headers)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, item);
    } else {
      headers.set(k, v);
    }
  }
  const hasNoBody = status === 204 || status === 304;
  const body = hasNoBody
    ? null
    : new ReadableStream<Uint8Array>({
        start(controller) {
          let settled = false;
          const cleanup = () => {
            signal?.removeEventListener("abort", onAbort);
          };
          const fail = (err: unknown) => {
            if (settled) return;
            settled = true;
            cleanup();
            try { controller.error(err); } catch { /* already closed */ }
          };
          const finish = () => {
            if (settled) return;
            settled = true;
            cleanup();
            try { controller.close(); } catch { /* already closed */ }
          };
          const onAbort = () => {
            res.destroy();
            fail(signal?.reason ?? new Error("Aborted"));
          };
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener("abort", onAbort, { once: true });
          res.on("data", chunk => {
            if (settled) return;
            try { controller.enqueue(chunk instanceof Uint8Array ? chunk : Buffer.from(chunk)); }
            catch (err) { fail(err); }
          });
          res.on("end", finish);
          res.on("error", fail);
          res.on("aborted", () => fail(new Error("Upstream response aborted")));
          res.on("close", () => {
            if (!settled) {
              if (res.complete) finish();
              else fail(signal?.aborted ? (signal.reason ?? new Error("Aborted")) : new Error("Upstream stream closed prematurely"));
            }
          });
        },
        cancel() {
          res.destroy();
        },
      });
  return new Response(body, { status, statusText: res.statusMessage ?? "", headers });
}

function directNodeFetch(url: URL, init: RequestInit): Promise<Response> {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === "https:";
    const fn = isHttps ? httpsRequest : httpRequest;
    const req = fn(
      url,
      {
        method: init.method ?? "GET",
        headers: toNodeHeaders(init.headers),
        signal: init.signal ?? undefined,
      },
      res => resolve(incomingToResponse(res, init.signal)),
    );
    req.on("error", reject);
    if (typeof init.body === "string" || init.body instanceof Uint8Array) {
      req.write(init.body);
    }
    req.end();
  });
}

class ProxyConnectRejected extends Error {}

function proxyNodeFetch(target: URL, init: RequestInit, proxyUrlStr: string): Promise<Response> {
  const proxy = new URL(proxyUrlStr);
  const proxyPort = Number(proxy.port) || (proxy.protocol === "https:" ? 443 : 80);
  const headers = toNodeHeaders(init.headers);

  // Plain HTTP target -> forward absolute URI directly to HTTP proxy
  if (target.protocol === "http:") {
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          host: proxy.hostname,
          port: proxyPort,
          method: init.method ?? "GET",
          path: target.toString(),
          headers: { ...headers, host: target.host },
          signal: init.signal ?? undefined,
        },
        res => resolve(incomingToResponse(res, init.signal)),
      );
      req.on("error", reject);
      if (typeof init.body === "string" || init.body instanceof Uint8Array) {
        req.write(init.body);
      }
      req.end();
    });
  }

  // HTTPS target -> HTTP CONNECT tunnel + TLS upgrade
  const targetPort = Number(target.port) || 443;
  return new Promise((resolve, reject) => {
    const signal = init.signal ?? undefined;
    if (signal?.aborted) return reject(signal.reason ?? new Error("Aborted"));

    const socket = netConnect({ host: proxy.hostname, port: proxyPort });
    let settled = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(err);
    };
    const onAbort = () => fail(signal?.reason ?? new Error("Aborted"));
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.on("error", fail);

    socket.once("connect", () => {
      const authority = `${target.hostname}:${targetPort}`;
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nConnection: keep-alive\r\n\r\n`);
    });

    let headBuf = "";
    const onData = (chunk: Buffer) => {
      headBuf += chunk.toString("latin1");
      const end = headBuf.indexOf("\r\n\r\n");
      if (end < 0) return;
      socket.off("data", onData);
      const statusLine = headBuf.slice(0, headBuf.indexOf("\r\n"));
      if (!/^HTTP\/1\.[01]\s+200\b/i.test(statusLine)) {
        return fail(new ProxyConnectRejected(`Proxy CONNECT failed: ${statusLine}`));
      }
      const tlsSocket = tlsConnect({ socket, servername: target.hostname });
      tlsSocket.on("error", fail);
      const req = httpsRequest(
        {
          host: target.hostname,
          port: targetPort,
          method: init.method ?? "GET",
          path: target.pathname + target.search,
          headers: { ...headers, host: target.host },
          createConnection: () => tlsSocket,
          signal,
        },
        res => {
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          resolve(incomingToResponse(res, signal));
        },
      );
      req.on("error", fail);
      if (typeof init.body === "string" || init.body instanceof Uint8Array) {
        req.write(init.body);
      }
      req.end();
    };
    socket.on("data", onData);
  });
}

export async function dispatchFetch(
  input: string | URL,
  init: RequestInit = {},
  networkMode: NetworkMode = "auto",
  systemProxyOverride?: string,
): Promise<Response> {
  const url = input instanceof URL ? input : new URL(input);
  if (networkMode === "direct") {
    return directNodeFetch(url, init);
  }
  if (networkMode === "system-proxy") {
    const proxyUrl = systemProxyOverride ?? detectSystemProxy();
    if (proxyUrl && !isLoopback(url)) {
      return proxyNodeFetch(url, init, proxyUrl);
    }
  }
  return fetch(url, init);
}

interface NetworkPing {
  ok: boolean;
  ms: number;
  status?: number;
}

async function pingEndpoint(
  url: URL,
  mode: "direct" | "system-proxy",
  signal: AbortSignal,
  proxyUrl?: string,
): Promise<NetworkPing> {
  const started = performance.now();
  const combined = AbortSignal.any([signal, AbortSignal.timeout(4_000)]);
  try {
    const res = await dispatchFetch(url, { method: "HEAD", signal: combined, redirect: "manual" }, mode, proxyUrl);
    await res.body?.cancel();
    // A missing root page or unsupported HEAD is normal. Auth, rate limits and
    // server failures cannot tell us which route is faster or usable.
    const ok = res.ok || res.status === 404 || res.status === 405;
    return { ok, status: res.status, ms: Math.round(performance.now() - started) };
  } catch (error) {
    // CONNECT 407/429/5xx are HTTP policy failures, not transport timings.
    if (error instanceof ProxyConnectRejected) throw error;
    return { ok: false, ms: Math.round(performance.now() - started) };
  }
}

function compareNetworkPings(direct: NetworkPing, proxy: NetworkPing, mode: NetworkMode): NetworkAdvice | undefined {
  if ((!direct.ok && direct.status) || (!proxy.ok && proxy.status)) return undefined;
  const stats = {
    directOk: direct.ok, ...(direct.ok ? { directMs: direct.ms } : {}),
    proxyOk: proxy.ok, ...(proxy.ok ? { proxyMs: proxy.ms } : {}),
  };
  if (!direct.ok && !proxy.ok) return { ...stats, reason: "both_unreachable" };
  if (!direct.ok) return { ...stats, recommended: "system-proxy", reason: "direct_unreachable" };
  if (!proxy.ok) return { ...stats, recommended: "direct", reason: "proxy_unreachable" };

  // A pinned mode is a user preference. Never try to reverse it for latency.
  // Only compare equivalent origin responses, not e.g. a fast proxy error page.
  if (mode === "auto" && direct.status === proxy.status) {
    const faster = (a: number, b: number) => b - a >= 200 && b >= a * 1.6;
    if (faster(direct.ms, proxy.ms)) return { ...stats, recommended: "direct", reason: "direct_faster" };
    if (faster(proxy.ms, direct.ms)) return { ...stats, recommended: "system-proxy", reason: "proxy_faster" };
  }
  return { ...stats, reason: "comparable" };
}

export async function probeNetworkAdvice(
  baseUrl: string,
  signal: AbortSignal,
  systemProxyOverride?: string,
  mode: NetworkMode = "auto",
): Promise<NetworkAdvice | undefined> {
  let url: URL;
  try {
    // Compare transport reachability without exposing a tenant path or URL
    // credential to the alternate route. The actual request keeps its URL.
    url = new URL(new URL(baseUrl).origin);
  } catch {
    return undefined;
  }
  if (isLoopback(url) || signal.aborted) return undefined;
  const proxyUrl = systemProxyOverride ?? detectSystemProxy();
  if (!proxyUrl) return undefined;

  async function sample() {
    const pair = await Promise.all([
      pingEndpoint(url, "direct", signal),
      pingEndpoint(url, "system-proxy", signal, proxyUrl),
    ]).catch(() => undefined);
    return pair && compareNetworkPings(pair[0], pair[1], mode);
  }

  // Confirm only a candidate change. Normal checks cost one pair of unauthenticated
  // HEADs. A single cold handshake or timeout must never cause a recommendation.
  const first = await sample();
  if (signal.aborted) return undefined;
  if (!first?.recommended) return first;
  if (first.recommended === mode) return undefined;
  const second = await sample();
  return !signal.aborted && second?.reason === first.reason ? second : undefined;
}
