import { setTimeout as delay } from "node:timers/promises";
import { searchIntent } from "../adapters/search-tools.js";
import { dispatchFetch } from "../adapters/transport.js";
import type {
  GenAIGroundingMetadata, GenAIRequestBody, UpstreamProfile,
} from "../types.js";
import type { CapabilitySidecarsConfig, WebSearchMode } from "./sidecars-store.js";

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
}

export interface WebSearchExecutionResult {
  provider: "tavily" | "bocha" | "brave" | "searxng" | "google-news-rss" | "bing-rss" | "wikipedia" | "live-weather" | "tech-api" | "monid" | "keenable" | "searchapi";
  query: string;
  results: WebSearchResultItem[];
  elapsedMs: number;
  fallbackNotes: string[];
}

export function hasWebSearchTool(body: GenAIRequestBody): boolean {
  return (body.tools ?? []).some(
    tool => tool.googleSearch !== undefined || tool.googleSearchRetrieval !== undefined,
  );
}

export function stripWebSearchTools(body: GenAIRequestBody): GenAIRequestBody {
  if (!body.tools?.length) return body;
  const cleaned = body.tools
    .map(tool => {
      const { googleSearch: _gs, googleSearchRetrieval: _gsr, ...rest } = tool;
      return rest;
    })
    .filter(tool => Object.keys(tool).length > 0);
  return {
    ...body,
    tools: cleaned.length ? cleaned : undefined,
    ...(searchIntent(body) === "requested" && body.toolConfig?.functionCallingConfig?.mode === "ANY"
      ? { toolConfig: undefined } : {}),
  };
}

export function extractSearchQuery(body: GenAIRequestBody): string {
  // A follow-up tool result must never reissue an earlier user's search.
  const turn = body.contents?.at(-1);
  if (!turn || (turn.role && turn.role !== "user") ||
      turn.parts.some(p => p.functionResponse || p.functionCall)) return "";
  return turn.parts.filter(p => !p.thought && typeof p.text === "string" && p.text.trim())
    .map(p => p.text!.trim()).join(" ").replace(/\s+/g, " ").trim().slice(0, 260);
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseBingRssXml(xml: string, maxResults = 5): WebSearchResultItem[] {
  const items: WebSearchResultItem[] = [];
  const itemRe = /<item>([\s\S]*?)<\/item>/gi;
  let match: RegExpExecArray | null;
  while ((match = itemRe.exec(xml)) !== null && items.length < maxResults) {
    const block = match[1] ?? "";
    const title = decodeXmlEntities(/<title>([\s\S]*?)<\/title>/i.exec(block)?.[1] ?? "");
    const url = decodeXmlEntities(/<link>([\s\S]*?)<\/link>/i.exec(block)?.[1] ?? "");
    const snippet = decodeXmlEntities(/<description>([\s\S]*?)<\/description>/i.exec(block)?.[1] ?? "");
    if (title && url && /^https?:\/\//i.test(url)) {
      items.push({ title, url, snippet: snippet.slice(0, 320) });
    }
  }
  return items;
}

class MonidError extends Error {}

async function searchMonid(query: string, apiKey: string, maxResults: number, signal: AbortSignal): Promise<WebSearchResultItem[]> {
  type Row = { title?: string; url?: string; text?: string };
  type Run = {
    runId?: string;
    status?: string;
    providerResponse?: { httpStatus?: number };
    output?: Row[] | { results?: Row[] };
  };
  const options = {
    redirect: "error" as const,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    signal,
  };
  const api = "https://api.monid.ai";
  const res = await dispatchFetch(`${api}/v1/run`, {
    ...options, method: "POST",
    body: JSON.stringify({
      provider: "everyinfra", endpoint: "/web/search",
      input: { body: { keyword: query, limit: maxResults } },
    }),
  });
  const invalid = new MonidError("invalid response");
  async function read(response: Response): Promise<Run> {
    if (!response.ok) throw new MonidError(`HTTP ${response.status}`);
    const data = await response.json().catch(() => null);
    signal.throwIfAborted();
    if (!data || typeof data !== "object" || Array.isArray(data)) throw invalid;
    return data as Run;
  }
  const failed = new Set(["FAILED", "TIMED_OUT", "STOPPED", "BLOCKED"]);
  let run = await read(res);
  if (res.status === 202) {
    if (typeof run.runId !== "string" || !run.runId.trim()) throw new MonidError("missing run ID");
    const url = `${api}/v1/runs/${encodeURIComponent(run.runId)}`;
    while (run.status !== "COMPLETED" && !failed.has(run.status ?? "")) {
      await delay(2_000, undefined, { signal: options.signal });
      run = await read(await dispatchFetch(url, { ...options, method: "GET" }));
      if (typeof run.status !== "string" || !run.status.trim()) throw invalid;
    }
  }
  if (run.status !== undefined && run.status !== "COMPLETED") {
    if (!failed.has(run.status)) throw invalid;
    throw new MonidError(`run ${run.status}`);
  }
  const status = run.providerResponse?.httpStatus;
  if (status !== undefined && (!Number.isInteger(status) || status < 100 || status > 599)) throw invalid;
  if (status && status >= 400) throw new MonidError(`EveryInfra HTTP ${status}`);
  const rows = Array.isArray(run.output) ? run.output : run.output?.results;
  if (!Array.isArray(rows) || rows.some(r => typeof r?.title !== "string" || !r.title.trim() ||
    typeof r.url !== "string" || !/^https?:\/\//i.test(r.url) || (r.text != null && typeof r.text !== "string"))) throw invalid;
  return rows
    .slice(0, maxResults)
    .map(r => ({ title: r.title!, url: r.url!, snippet: (r.text ?? "").slice(0, 320) }));
}

async function searchTavily(query: string, apiKey: string, maxResults: number, signal: AbortSignal): Promise<WebSearchResultItem[]> {
  const res = await dispatchFetch("https://api.tavily.com/search", {
    method: "POST", redirect: "error",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      api_key: apiKey,
      query,
      max_results: maxResults,
      search_depth: "basic",
      include_answer: false,
    }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
  });
  if (!res.ok) throw new Error(`Tavily HTTP ${res.status}`);
  const data = await res.json() as { results?: Array<{ title?: string; url?: string; content?: string }> };
  return (data.results ?? [])
    .filter(r => r.title && r.url)
    .slice(0, maxResults)
    .map(r => ({ title: r.title!, url: r.url!, snippet: (r.content ?? "").slice(0, 320) }));
}

async function searchBocha(query: string, apiKey: string, maxResults: number, signal: AbortSignal): Promise<WebSearchResultItem[]> {
  const res = await dispatchFetch("https://api.bochaai.com/v1/web-search", {
    method: "POST", redirect: "error",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ query, count: maxResults, summary: true }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
  });
  if (!res.ok) throw new Error(`Bocha HTTP ${res.status}`);
  const data = await res.json() as {
    data?: { webPages?: { value?: Array<{ name?: string; url?: string; snippet?: string; summary?: string }> } };
  };
  return (data.data?.webPages?.value ?? [])
    .filter(r => r.name && r.url)
    .slice(0, maxResults)
    .map(r => ({ title: r.name!, url: r.url!, snippet: (r.summary || r.snippet || "").slice(0, 320) }));
}

async function searchBrave(query: string, apiKey: string, maxResults: number, signal: AbortSignal): Promise<WebSearchResultItem[]> {
  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${maxResults}`;
  const res = await dispatchFetch(url, {
    method: "GET", redirect: "error",
    headers: { Accept: "application/json", "X-Subscription-Token": apiKey },
    signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
  });
  if (!res.ok) throw new Error(`Brave HTTP ${res.status}`);
  const data = await res.json() as { web?: { results?: Array<{ title?: string; url?: string; description?: string }> } };
  return (data.web?.results ?? [])
    .filter(r => r.title && r.url)
    .slice(0, maxResults)
    .map(r => ({ title: r.title!, url: r.url!, snippet: (r.description ?? "").slice(0, 320) }));
}

async function searchSearxng(query: string, baseUrl: string, maxResults: number, signal: AbortSignal): Promise<WebSearchResultItem[]> {
  const target = new URL(baseUrl);
  target.pathname = target.pathname.replace(/\/+$/, "") + (target.pathname.endsWith("/search") ? "" : "/search");
  target.searchParams.set("q", query);
  target.searchParams.set("format", "json");
  const res = await dispatchFetch(target.toString(), {
    method: "GET", redirect: "error",
    headers: { Accept: "application/json" },
    signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
  });
  if (!res.ok) throw new Error(`SearXNG HTTP ${res.status}`);
  const data = await res.json() as { results?: Array<{ title?: string; url?: string; content?: string }> };
  return (data.results ?? [])
    .filter(r => r.title && r.url)
    .slice(0, maxResults)
    .map(r => ({ title: r.title!, url: r.url!, snippet: (r.content ?? "").slice(0, 320) }));
}

/** Works without a key on the public endpoint; an optional key uses that account's own quota. */
async function searchKeenable(query: string, apiKey: string | undefined, maxResults: number, signal: AbortSignal): Promise<WebSearchResultItem[]> {
  const res = await dispatchFetch(`https://api.keenable.ai/v1/search${apiKey ? "" : "/public"}`, {
    method: "POST", redirect: "error",
    headers: {
      "Content-Type": "application/json",
      "X-Keenable-Title": "Agent Dispatch",
      ...(apiKey ? { "X-API-Key": apiKey } : {}),
    },
    body: JSON.stringify({ query, max_results: maxResults }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
  });
  if (!res.ok) throw new Error(`Keenable HTTP ${res.status}`);
  const data = await res.json() as { results?: Array<{ title?: string; url?: string; snippet?: string }> };
  return (data.results ?? [])
    .filter(r => r.title && r.url)
    .slice(0, maxResults)
    .map(r => ({ title: r.title!, url: r.url!, snippet: (r.snippet ?? "").slice(0, 320) }));
}

class SearchApiError extends Error {}

/** One Google results page. Favicons and thumbnails arrive as inline base64, so only text fields are read. */
async function searchSearchApi(query: string, apiKey: string, maxResults: number, signal: AbortSignal): Promise<WebSearchResultItem[]> {
  // Header errors can quote the value, so reject unusable keys before the request.
  if (!/^[\x21-\x7e]+$/.test(apiKey)) throw new SearchApiError("invalid API key format");
  const res = await dispatchFetch(`https://www.searchapi.io/api/v1/search?engine=google&q=${encodeURIComponent(query)}`, {
    method: "GET", redirect: "error",
    headers: { Accept: "application/json", Authorization: `Bearer ${apiKey}` },
    signal,
  });
  if (!res.ok) throw new SearchApiError(`HTTP ${res.status}${res.status === 401 ? " (check the API key)" : ""}`);
  const data = await res.json().catch(() => null) as {
    error?: unknown;
    search_metadata?: { status?: unknown };
    organic_results?: unknown;
  } | null;
  signal.throwIfAborted();
  const invalid = new SearchApiError("invalid response");
  if (!data || typeof data !== "object") throw invalid;
  const status = data.search_metadata?.status;
  const finished = status === "Success";
  if (data.error) {
    if (finished && data.error === "Google didn't return any results.") return [];
    throw new SearchApiError(`HTTP ${res.status} with a search error`);
  }
  if (status !== undefined && !finished) throw new SearchApiError("search did not finish");
  const rows = data.organic_results;
  if (rows === undefined && finished) return [];
  if (!Array.isArray(rows)) throw invalid;
  const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
  const results = rows.flatMap((row: Record<string, unknown> | null) => {
    const url = text(row?.link);
    if (!row || !/^https?:\/\//i.test(url)) return [];
    const title = text(row.title);
    // Google often returns an opaque redirect. Name the site it stands for.
    const site = /^https?:\/\/www\.google\.com\/goto\?/i.test(url) ? text(row.domain) || text(row.source) : "";
    return [{
      title: title && site ? `${title} (${site})` : title || site || url,
      url,
      snippet: [text(row.date), text(row.snippet)].filter(Boolean).join(" · ").slice(0, 320),
    }];
  });
  if (rows.length && !results.length) throw invalid;
  return results.slice(0, maxResults);
}

async function fetchBingRssEndpoint(host: string, query: string, maxResults: number, signal: AbortSignal): Promise<WebSearchResultItem[]> {
  const url = `https://${host}/search?q=${encodeURIComponent(query)}&format=rss`;
  const res = await dispatchFetch(
    url,
    {
      method: "GET",
      redirect: "error",
      headers: {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        Accept: "application/rss+xml, application/xml, text/xml, */*",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
      },
      signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
    },
    "auto",
  );
  if (!res.ok) throw new Error(`Bing RSS (${host}) HTTP ${res.status}`);
  const xml = await res.text();
  return parseBingRssXml(xml, maxResults);
}

const DEGRADED_HOST_RE = /(?:^|\.)(?:dictionary\.cambridge\.org|iciba\.com|youdao\.com|rili\.com\.cn|tthuangli\.com|zzhuangli\.com|douyin\.com|iesdouyin\.com|tiktok\.com|kuaishou\.com|xiaohongshu\.com)$/i;
export function isDegradedBingBatch(query: string, items: WebSearchResultItem[]): boolean {
  if (!items.length) return true;
  // Bing CN RSS strips `site:` operators and substitutes dictionary/unrelated pages
  if (/\bsite:\S+/i.test(query)) return true;
  const wantsVideo = /抖音|tiktok|快手|小红书|视频/i.test(query);
  const multiTerm = query.trim().split(/\s+/).length >= 2 || query.trim().length >= 8;
  let junkCount = 0;
  for (const item of items) {
    try {
      const parsed = new URL(item.url);
      const isJunkHost = !wantsVideo && (DEGRADED_HOST_RE.test(parsed.hostname) || parsed.pathname.startsWith("/dict/"));
      const isBareRoot = multiTerm && (parsed.pathname === "/" || parsed.pathname === "");
      if (isJunkHost || isBareRoot) junkCount++;
    } catch {
      junkCount++;
    }
  }
  return junkCount / items.length >= 0.6;
}

async function searchBingRss(query: string, maxResults: number, signal: AbortSignal): Promise<WebSearchResultItem[]> {
  for (const host of ["cn.bing.com", "www.bing.com"]) {
    try {
      const items = await fetchBingRssEndpoint(host, query, maxResults, signal);
      if (items.length > 0 && !isDegradedBingBatch(query, items)) return items;
    } catch (err) {
      if (signal.aborted) throw err;
    }
  }
  return [];
}

export function resolveGeminiSearchUpstream(
  config: CapabilitySidecarsConfig,
  upstreams: UpstreamProfile[],
): UpstreamProfile | undefined {
  const { mode, geminiUpstreamId, geminiModel } = config.search;
  if (mode !== "gemini" || !geminiUpstreamId) return;
  return upstreams.find(u => u.id === geminiUpstreamId && u.enabled && !u.repair &&
    u.protocol === "google-native" && u.apiKey && (geminiModel || u.defaultModel));
}

export async function runExternalSearchCascade(
  query: string,
  config: CapabilitySidecarsConfig,
  resolvedKeys: { tavily?: string; bocha?: string; brave?: string; searchapi?: string },
  signal: AbortSignal,
): Promise<WebSearchExecutionResult> {
  const started = performance.now();
  const maxResults = config.search.maxResults ?? 5;
  const mode: WebSearchMode = config.search.mode;
  // Keep the exported name for API compatibility. One selection authorizes
  // one service, never the next configured key or an unrelated free service.
  let run: (() => Promise<WebSearchResultItem[]>) | undefined;
  switch (mode) {
    case "monid": {
      const apiKey = process.env.MONID_API_KEY?.trim();
      if (apiKey) run = () => {
        const deadline = AbortSignal.timeout(8_000);
        return searchMonid(query, apiKey, maxResults, AbortSignal.any([signal, deadline])).catch(err => {
          if (deadline.aborted) throw new MonidError("search timed out");
          throw err;
        });
      };
      break;
    }
    case "tavily":
      if (resolvedKeys.tavily) run = () => searchTavily(query, resolvedKeys.tavily!, maxResults, signal);
      break;
    case "bocha":
      if (resolvedKeys.bocha) run = () => searchBocha(query, resolvedKeys.bocha!, maxResults, signal);
      break;
    case "brave":
      if (resolvedKeys.brave) run = () => searchBrave(query, resolvedKeys.brave!, maxResults, signal);
      break;
    case "searchapi": {
      const apiKey = resolvedKeys.searchapi;
      if (apiKey) run = () => {
        const deadline = AbortSignal.timeout(8_000);
        return searchSearchApi(query, apiKey, maxResults, AbortSignal.any([signal, deadline])).catch(err => {
          if (deadline.aborted) throw new SearchApiError("search timed out");
          throw err;
        });
      };
      break;
    }
    case "searxng":
      if (config.search.searxngUrl) run = () => searchSearxng(query, config.search.searxngUrl!, maxResults, signal);
      break;
    case "keenable":
      run = () => searchKeenable(query, process.env.KEENABLE_API_KEY?.trim() || undefined, maxResults, signal);
      break;
    case "bing-rss":
      run = () => searchBingRss(query, maxResults, signal);
      break;
    default:
      throw new Error("An external search service must be selected");
  }
  const fallbackNotes: string[] = [];
  let results: WebSearchResultItem[] = [];
  if (run && query.trim()) {
    try {
      signal.throwIfAborted();
      results = await run();
      if (!results.length) fallbackNotes.push(mode + ": empty results");
    } catch (err) {
      if (signal.aborted) throw err;
      const reason = err instanceof MonidError || err instanceof SearchApiError ? err.message : "search failed";
      fallbackNotes.push(mode + ": " + reason);
    }
  } else fallbackNotes.push(mode + ": missing configuration or query");
  return { provider: mode, query, results, elapsedMs: Math.round(performance.now() - started), fallbackNotes };
}

export function buildGroundingMetadata(
  query: string,
  results: WebSearchResultItem[],
): GenAIGroundingMetadata {
  return {
    webSearchQueries: [query],
    groundingChunks: results.map(item => ({
      web: { uri: item.url, title: item.title },
    })),
    groundingSupports: results.length
      ? [{
          segment: { startIndex: 0, endIndex: 0, text: "" },
          groundingChunkIndices: results.map((_, idx) => idx),
        }]
      : [],
  };
}

export function buildGroundedRequestBody(
  originalBody: GenAIRequestBody,
  searchResult: WebSearchExecutionResult,
): GenAIRequestBody {
  const cleaned = stripWebSearchTools(originalBody);
  const formatted = searchResult.results.length
    ? searchResult.results
        .map((r, i) => `[${i + 1}] ${r.title}\nURL: ${r.url}\nSnippet: ${r.snippet}`)
        .join("\n\n")
    : "(No live web results were returned for this query.)";

  const isFreeFallback = searchResult.provider === "bing-rss" || searchResult.provider === "google-news-rss" || searchResult.provider === "wikipedia";
  const groundingPolicy =
    `Strict grounding rules: (1) Base your answer ONLY on the retrieved snippets below and cite sources with [1], [2], etc. ` +
    `(2) NEVER fill in missing facts from pretraining memory while attributing them to the cited URLs. ` +
    `(3) If the retrieved snippets do not contain the requested details, explicitly state that the search results did not cover it` +
    (isFreeFallback
      ? ` (note: Dispatch is currently using the no-key free fallback engine; for deep technical docs or full-page recall, configure a free Tavily/Bocha/Brave API key in Dispatch -> Capabilities -> Web Search).`
      : `.`);

  const injectedBlock =
    `[Dispatch Live Web Search · provider=${searchResult.provider} · query="${searchResult.query}"]\n` +
    `${groundingPolicy}\n\n${formatted}`;

  // Inject ephemeral search results into the latest user turn instead of mutating systemInstruction,
  // preserving prefix prompt-cache hits across multi-turn conversations.
  const contents = [...(cleaned.contents ?? [])];
  for (let i = contents.length - 1; i >= 0; i--) {
    const turn = contents[i];
    if (turn && (!turn.role || turn.role === "user")) {
      contents[i] = {
        ...turn,
        parts: [{ text: injectedBlock }, ...(turn.parts ?? [])],
      };
      return { ...cleaned, contents };
    }
  }

  const existingSys = cleaned.systemInstruction?.parts ?? cleaned.system_instruction?.parts ?? [];
  return {
    ...cleaned,
    systemInstruction: {
      parts: [...existingSys, { text: injectedBlock }],
    },
  };
}
