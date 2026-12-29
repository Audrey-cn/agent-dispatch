import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement as h, type ComponentProps, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import CapabilitiesDeck from "../../ui/src/components/CapabilitiesDeck";
import { SearchSection } from "../../ui/src/components/capabilities/SearchSection";
import { I18nContext } from "../../ui/src/i18n";
import { dispatchFetch } from "../src/adapters/transport.js";
import { applySearchPolicy } from "../src/capabilities/search-policy.js";
import { CapabilitySidecarStore } from "../src/capabilities/sidecars-store.js";
import { runExternalSearchCascade } from "../src/capabilities/web-search.js";
import type { ResolvedExecutionPlan } from "../src/types.js";

vi.mock("../src/adapters/transport.js", () => ({ dispatchFetch: vi.fn() }));

type HeaderProps = { section: string; action: ReactElement<{ onClick(): void; disabled: boolean }> };
const header = vi.hoisted(() => vi.fn((_props: HeaderProps) => null));
vi.mock("../../ui/src/components/capabilities/CapabilityHeader", () => ({ CapabilityHeader: header }));

const IMAGE = "data:image/png;base64,iVBORw0KGgo=";
const GOTO = "https://www.google.com/goto?url=opaque";
const page = (rest: object) => Response.json({ search_metadata: { status: "Success" }, ...rest });

describe("SearchApi web search", () => {
  const request = vi.mocked(dispatchFetch);
  let dir: string;
  let store: CapabilitySidecarStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dispatch-search-"));
    vi.stubEnv("SEARCHAPI_API_KEY", " fixture-key ");
    store = new CapabilitySidecarStore(dir);
  });

  afterEach(() => {
    request.mockReset();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  function search(signal = new AbortController().signal, query = "local gateway") {
    store.set({ search: { mode: "searchapi", maxResults: 3 } }, []);
    return runExternalSearchCascade(query, store.get(), { ...store.getResolvedKeys(), tavily: "other" }, signal);
  }

  it("stays off until selected, even with a key in the environment", () => {
    const tier = () => store.getEffectiveStatus([]).search.activeTier;
    assert.equal(tier(), "native-auto");
    store.set({ search: { mode: "searchapi" } }, []);
    assert.equal(tier(), "searchapi");
    vi.stubEnv("SEARCHAPI_API_KEY", undefined);
    assert.equal(tier(), "unconfigured");
    assert.equal(request.mock.calls.length, 0);
  });

  it("prefers a saved key, masks it and keeps it on a masked save", () => {
    assert.equal(store.getResolvedKeys().searchapi, "fixture-key");
    const masked = store.set({ search: { mode: "searchapi", searchapiApiKey: "saved-key" } }, []);
    assert.equal(JSON.stringify(masked).includes("saved-key"), false);
    store.set({ search: { searchapiApiKey: masked.search.searchapiApiKeyMasked } }, []);
    assert.equal(new CapabilitySidecarStore(dir).getResolvedKeys().searchapi, "saved-key");
    store.set({ search: { searchapiApiKey: "" } }, []);
    assert.equal(store.getEffectiveStatus([]).search.searchapiSource, "env");
  });

  it("sends one request and maps text fields only", async () => {
    request.mockResolvedValueOnce(page({ organic_results: [
      { title: "Dispatch", link: "https://example.org", domain: "example.org", date: "Dec 1, 2026", snippet: "Gateway",
        favicon: IMAGE, thumbnail: IMAGE, sitelinks: { inline: [{ title: "x", image: IMAGE }] } },
      { title: "No link", snippet: "dropped" },
      null,
      { title: "Redirect", link: GOTO, domain: "example.com", snippet: "x".repeat(400) },
      { link: "https://example.org/untitled" },
      { title: "Over the limit", link: "https://example.org/4" },
    ] }));
    const result = await search(undefined, "本地 网关 & more");
    assert.equal(request.mock.calls.length, 1);
    const [url, init] = request.mock.calls[0]!;
    assert.deepEqual([...new URL(String(url)).searchParams], [["engine", "google"], ["q", "本地 网关 & more"]]);
    assert.equal(new URL(String(url)).origin + new URL(String(url)).pathname, "https://www.searchapi.io/api/v1/search");
    assert.equal(init?.method, "GET");
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer fixture-key");
    assert.equal(result.provider, "searchapi");
    assert.deepEqual(result.results, [
      { title: "Dispatch", url: "https://example.org", snippet: "Dec 1, 2026 · Gateway" },
      { title: "Redirect (example.com)", url: GOTO, snippet: "x".repeat(320) },
      { title: "https://example.org/untitled", url: "https://example.org/untitled", snippet: "" },
    ]);
  });

  it("gives the main model results without inline images", async () => {
    store.set({ search: { mode: "searchapi" } }, []);
    request.mockImplementation(async input => page({ organic_results: [{
      title: "Hit for " + new URL(String(input)).searchParams.get("q"), link: GOTO, domain: "example.com",
      snippet: "Gateway", favicon: IMAGE, thumbnail: IMAGE,
    }] }));
    const ask = async (text: string) => {
      const body = { contents: [{ role: "user", parts: [{ text }] }], tools: [{ googleSearch: {} }],
        toolConfig: { functionCallingConfig: { mode: "ANY" } } };
      const plan = { transformedBody: body, targets: [{ upstream: { protocol: "google-native" }, model: "main" }] };
      const out = await applySearchPolicy({ body, slotId: "main", requestId: text, audits: [], isStream: false,
        signal: new AbortController().signal }, plan as ResolvedExecutionPlan, store.get(), store, () => [], false, false);
      return JSON.stringify([plan.transformedBody, out]);
    };
    const [first, second] = await Promise.all([ask("one"), ask("two")]);
    assert.match(first!, /\[1\] Hit for one \(example\.com\)/);
    assert.match(second!, /\[1\] Hit for two \(example\.com\)/);
    assert.doesNotMatch(first! + second!, /data:image|base64/);
  });

  it.each([
    ["Google's no-results answer", { error: "Google didn't return any results." }],
    ["a finished search without a list", {}],
    ["an empty list", { organic_results: [] }],
  ])("reports %s as empty", async (_name, body) => {
    request.mockResolvedValueOnce(page(body));
    assert.deepEqual((await search()).fallbackNotes, ["searchapi: empty results"]);
  });

  it.each([
    [401, '{"error":"secret"}', "HTTP 401 (check the API key)"],
    [429, "secret", "HTTP 429"],
    [200, '{"error":"secret","organic_results":[{"title":"x","link":"https://example.org"}]}', "HTTP 200 with a search error"],
    [200, '{"error":"Google didn\'t return any results."}', "HTTP 200 with a search error"],
    [200, '{"search_metadata":{"status":"Processing"}}', "search did not finish"],
    [200, "secret", "invalid response"], [200, "{}", "invalid response"],
    [200, '{"organic_results":[{"title":"secret"}]}', "invalid response"],
  ] as const)("sanitizes HTTP %s (%s) and tries no other service", async (status, body, note) => {
    request.mockResolvedValueOnce(new Response(body, { status }));
    const result = await search();
    assert.deepEqual([result.results, result.fallbackNotes], [[], ["searchapi: " + note]]);
    assert.equal(request.mock.calls.length, 1);
  });

  it("does not disclose transport errors or send an unusable key", async () => {
    request.mockRejectedValueOnce(new Error("Bearer fixture-key"));
    assert.deepEqual((await search()).fallbackNotes, ["searchapi: search failed"]);
    vi.stubEnv("SEARCHAPI_API_KEY", "bad\nkey");
    assert.deepEqual((await search()).fallbackNotes, ["searchapi: invalid API key format"]);
    assert.equal(request.mock.calls.length, 1);
  });

  it.each(["caller", "deadline"])("stops on the %s signal, also while reading the body", async source => {
    const caller = new AbortController();
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    request.mockImplementationOnce(async (_, init) => new Response(new ReadableStream({
      start(body) {
        init!.signal!.addEventListener("abort", () => body.error(init!.signal!.reason));
        setImmediate(() => (source === "caller" ? caller : deadline).abort());
      },
    })));
    const result = search(caller.signal);
    if (source === "caller") await assert.rejects(result, { name: "AbortError" });
    else assert.deepEqual((await result).fallbackNotes, ["searchapi: search timed out"]);
    assert.deepEqual(timeout.mock.calls, [[8_000]]);
  });

  it("confirms before sending one test query", () => {
    const state = store.set({ search: { mode: "searchapi" } }, []);
    const onTestSearch = vi.fn();
    const props = { state, onTestSearch, routes: { slots: [] }, upstreams: [], capabilities: [] };
    renderToStaticMarkup(h(I18nContext.Provider, { value: "en" },
      h(CapabilitiesDeck, props as unknown as ComponentProps<typeof CapabilitiesDeck>)));
    const button = header.mock.calls.find(([p]) => p.section === "search")![0].action.props;
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal("window", { confirm });
    button.onClick();
    assert.match(confirm.mock.calls[0]![0], /to SearchApi\?/);
    assert.equal(onTestSearch.mock.calls.length, 0);
    button.onClick();
    assert.deepEqual(onTestSearch.mock.calls, [["TypeScript official site"]]);
  });

  it("shows the key field and says that queries are logged", () => {
    const state = store.set({ search: { mode: "searchapi" } }, []);
    const html = renderToStaticMarkup(h(SearchSection, {
      openKey: "search", searchMode: "searchapi", searchLabels: { searchapi: "SearchApi" }, searchapiKey: "",
      eff: state.effective, saved: state.search, upstreams: [], geminiUpstreamId: "", geminiModel: "",
    } as unknown as ComponentProps<typeof SearchSection>));
    assert.match(html, /SearchApi API Key/);
    assert.match(html, /Using the environment key/);
    assert.match(html, /SearchApi logs queries and stores responses/);
  });
});
