import { BlockList, isIP } from "node:net";
import { lookup } from "node:dns/promises";
import { get as httpGet, type IncomingMessage } from "node:http";
import { get as httpsGet } from "node:https";
import type { GenAIRequestBody } from "../types.js";

export interface FetchedUrlPage {
  url: string;
  title: string;
  content: string;
  status: number;
}

export function hasUrlContextTool(body: GenAIRequestBody): boolean {
  return (body.tools ?? []).some(tool => tool.urlContext !== undefined);
}

export function stripUrlContextTool(body: GenAIRequestBody): GenAIRequestBody {
  if (!body.tools?.length) return body;
  const cleaned = body.tools
    .map(tool => {
      if (tool.urlContext === undefined) return tool;
      const { urlContext: _u, ...rest } = tool;
      return rest;
    })
    .filter(tool => Object.keys(tool).length > 0);
  return {
    ...body,
    tools: cleaned.length ? cleaned : undefined,
  };
}

const special = new BlockList();
for (const [ip, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) special.addSubnet(ip, bits);
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
special.addSubnet("2001::", 23, "ipv6");
special.addSubnet("2001:db8::", 32, "ipv6");
special.addSubnet("2002::", 16, "ipv6");
special.addSubnet("3fff::", 20, "ipv6");

function publicAddress(ip: string): boolean {
  if (isIP(ip) === 4) return !special.check(ip);
  // Positive allowlist excludes mapped IPv4, NAT64, loopback and link-local addresses.
  return isIP(ip) === 6 && globalV6.check(ip, "ipv6") && !special.check(ip, "ipv6");
}

export function isPublicHttpUrl(rawUrl: string): boolean {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  if (u.username || u.password) return false;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return false;

  return isIP(host) ? publicAddress(host) : !host.endsWith(".localhost");
}

// Pin the validated address on a fresh socket. Preserve Host, TLS name and certificate checks.
// Never let a proxy, automatic redirect or a second DNS resolution choose a different target.
async function publicGet(
  url: URL,
  signal: AbortSignal,
  accept = "text/html, text/plain, application/json",
): Promise<IncomingMessage> {
  if (!isPublicHttpUrl(url.href)) throw new Error("Restricted URL");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = await lookup(host, { all: true });
  if (!addresses.length || addresses.some(a => !publicAddress(a.address))) throw new Error("Restricted address");
  const selected = addresses.find(a => a.family === 4) ?? addresses[0]!;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const get = url.protocol === "https:" ? httpsGet : httpGet;
    const req = get(url, {
      agent: false, family: selected.family, signal,
      lookup: (_name, _options, callback) => callback(null, selected.address, selected.family),
      headers: { "User-Agent": "DispatchUrlContext/1.0", Accept: accept },
    }, resolve);
    req.on("error", reject);
  });
}

export async function fetchPublicBinary(
  rawUrl: string,
  signal: AbortSignal,
  options: { maxBytes: number; maxRedirects?: number; timeoutMs?: number; accept?: string },
): Promise<{ data: Buffer; contentType: string }> {
  const accept = options.accept ?? "image/*";
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs ?? 30_000)]);
  let next = new URL(rawUrl);
  let res = await publicGet(next, deadline, accept);
  try {
    for (let hop = 0; [301, 302, 303, 307, 308].includes(res.statusCode ?? 0); hop++) {
      res.destroy();
      if (hop >= (options.maxRedirects ?? 4) || !res.headers.location) throw new Error("Too many redirects");
      next = new URL(res.headers.location, next);
      res = await publicGet(next, deadline, accept);
    }
    if (res.statusCode !== 200) throw new Error(`HTTP ${res.statusCode}`);
    const declared = Number(res.headers["content-length"]);
    if (Number.isFinite(declared) && declared > options.maxBytes) throw new Error("Response too large");
    const contentType = (res.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of res) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > options.maxBytes) throw new Error("Response too large");
      chunks.push(bytes);
    }
    return { data: Buffer.concat(chunks), contentType };
  } finally {
    res.destroy();
  }
}

export function extractUrlsFromLatestUserTurn(body: GenAIRequestBody, maxUrls = 3): string[] {
  const choice = body.toolConfig?.functionCallingConfig;
  if (choice?.mode?.toUpperCase() === "NONE" || choice?.allowedFunctionNames?.length ||
      body.tools?.some(t => Object.keys(t).some(k => k !== "urlContext"))) return [];
  const turn = body.contents?.at(-1);
  if (!turn || (turn.role && turn.role !== "user") ||
      turn.parts.some(p => p.functionResponse || p.functionCall)) return [];
  const text = turn.parts
    .filter(p => !p.thought && typeof p.text === "string")
    .map(p => p.text!)
    .join("\n");
  if (!text) return [];
  const matches = text.match(/https?:\/\/[^\s<>"'`\u3000-\u303F\uFF00-\uFFEF]+/gi) ?? [];
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const m of matches) {
    const cleaned = m.replace(/[),.;:!?]+$/, "");
    if (!seen.has(cleaned) && isPublicHttpUrl(cleaned)) {
      seen.add(cleaned);
      urls.push(cleaned);
      if (urls.length >= maxUrls) break;
    }
  }
  return urls;
}

export function htmlToCleanText(html: string, maxChars = 4000): { title: string; text: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const decode = (s: string) => s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ");

  const title = titleMatch?.[1] ? decode(titleMatch[1]).replace(/\s+/g, " ").trim().slice(0, 160) : "";
  const stripped = html
    .replace(/<head[\s\S]*?<\/head>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
    .replace(/<[^>]+>/g, " ");
  const text = decode(stripped).replace(/\s+/g, " ").trim().slice(0, maxChars);
  return { title, text };
}

export async function fetchUrlContexts(
  urls: string[],
  signal: AbortSignal,
): Promise<FetchedUrlPage[]> {
  const safeUrls = urls.filter(isPublicHttpUrl);
  const settled = await Promise.all(safeUrls.map(async (url): Promise<FetchedUrlPage | undefined> => {
    try {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
      let next = new URL(url);
      let res = await publicGet(next, deadline);
      for (let hop = 0; [301, 302, 303, 307, 308].includes(res.statusCode ?? 0); hop++) {
        res.destroy();
        if (hop >= 4 || !res.headers.location) return undefined;
        next = new URL(res.headers.location, next);
        res = await publicGet(next, deadline);
      }
      const ct = (res.headers["content-type"] ?? "").toLowerCase();
      if (res.statusCode !== 200 || (ct && !/^(text\/|application\/(json|xml|xhtml\+xml))/.test(ct))) {
        res.destroy();
        return undefined;
      }
      let size = 0;
      const chunks: Buffer[] = [];
      for await (const chunk of res) {
        size += chunk.length;
        if (size > 131_072) return undefined;
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      const { title, text } = ct.includes("html") || raw.trimStart().startsWith("<")
        ? htmlToCleanText(raw)
        : { title: "", text: raw.trim().slice(0, 4000) };
      if (!text) return undefined;
      return { url, title: title || url, content: text, status: res.statusCode };
    } catch {
      return undefined;
    }
  }));
  return settled.filter((x): x is FetchedUrlPage => Boolean(x));
}

export function buildUrlContextBody(originalBody: GenAIRequestBody, pages: FetchedUrlPage[]): GenAIRequestBody {
  const cleaned = stripUrlContextTool(originalBody);
  if (!pages.length) return cleaned;
  const block = pages
    .map((p, i) => `[URL #${i + 1}] ${p.title}\nSource: ${p.url}\nContent:\n${p.content}`)
    .join("\n\n---\n\n");
  const injectedText = `[Dispatch URL Context · fetched ${pages.length} page(s)]\nUse the fetched webpage content below to answer accurately:\n\n${block}`;
  // Inject ephemeral fetched webpage text into the latest user turn so static systemInstruction stays cache-hot.
  const contents = [...(cleaned.contents ?? [])];
  for (let i = contents.length - 1; i >= 0; i--) {
    const turn = contents[i];
    if (turn && (!turn.role || turn.role === "user")) {
      contents[i] = {
        ...turn,
        parts: [{ text: injectedText }, ...(turn.parts ?? [])],
      };
      return { ...cleaned, contents };
    }
  }

  const existingSys = cleaned.systemInstruction?.parts ?? cleaned.system_instruction?.parts ?? [];
  return {
    ...cleaned,
    systemInstruction: {
      parts: [
        ...existingSys,
        { text: injectedText },
      ],
    },
  };
}
