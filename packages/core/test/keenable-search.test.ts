import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement as h, type ComponentProps, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import CapabilitiesDeck from "../../ui/src/components/CapabilitiesDeck";
import { I18nContext } from "../../ui/src/i18n";
import { dispatchFetch } from "../src/adapters/transport.js";
import { CapabilitySidecarStore } from "../src/capabilities/sidecars-store.js";
import { runExternalSearchCascade } from "../src/capabilities/web-search.js";

vi.mock("../src/adapters/transport.js", () => ({ dispatchFetch: vi.fn() }));

type HeaderProps = { section: string; action: ReactElement<{ onClick(): void; disabled: boolean }> };
const header = vi.hoisted(() => vi.fn((_props: HeaderProps) => null));
vi.mock("../../ui/src/components/capabilities/CapabilityHeader", () => ({ CapabilityHeader: header }));

describe("Keenable web search", () => {
  const request = vi.mocked(dispatchFetch);
  let dir: string;
  let store: CapabilitySidecarStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dispatch-search-"));
    vi.stubEnv("KEENABLE_API_KEY", undefined);
    store = new CapabilitySidecarStore(dir);
  });

  afterEach(() => {
    request.mockReset();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  function search(signal = new AbortController().signal) {
    store.set({ search: { mode: "keenable", maxResults: 2 } }, []);
    return runExternalSearchCascade("local gateway", store.get(), { tavily: "other" }, signal);
  }

  it("stays off until selected, even with a key in the environment", () => {
    vi.stubEnv("KEENABLE_API_KEY", "fixture-key");
    assert.equal(store.getEffectiveStatus([]).search.activeTier, "native-auto");
    store.set({ search: { mode: "keenable" } }, []);
    assert.equal(store.getEffectiveStatus([]).search.activeTier, "keenable");
    assert.equal(request.mock.calls.length, 0);
  });

  it("searches the public endpoint without a key and maps snippets", async () => {
    request.mockResolvedValueOnce(Response.json({ results: [
      { title: "Dispatch", url: "https://example.org", description: "", snippet: "Gateway" },
      { title: "No URL", snippet: "dropped" },
      { title: "Second", url: "https://example.org/2", snippet: "x".repeat(400) },
      { title: "Over the limit", url: "https://example.org/3" },
    ] }));
    const result = await search();
    const [url, init] = request.mock.calls[0]!;
    const headers = new Headers(init?.headers);
    assert.equal(url, "https://api.keenable.ai/v1/search/public");
    assert.equal(init?.method, "POST");
    assert.equal(headers.get("X-Keenable-Title"), "Agent Dispatch");
    assert.equal(headers.has("X-API-Key"), false);
    assert.deepEqual(JSON.parse(String(init?.body)), { query: "local gateway", max_results: 2 });
    assert.equal(result.provider, "keenable");
    assert.deepEqual(result.results, [
      { title: "Dispatch", url: "https://example.org", snippet: "Gateway" },
      { title: "Second", url: "https://example.org/2", snippet: "x".repeat(320) },
    ]);
  });

  it("sends an optional key only to the keyed endpoint", async () => {
    vi.stubEnv("KEENABLE_API_KEY", " fixture-key ");
    request.mockResolvedValueOnce(Response.json({ results: [] }));
    assert.deepEqual((await search()).fallbackNotes, ["keenable: empty results"]);
    const [url, init] = request.mock.calls[0]!;
    assert.equal(url, "https://api.keenable.ai/v1/search");
    assert.equal(new Headers(init?.headers).get("X-API-Key"), "fixture-key");
  });

  it.each([
    ["HTTP 429", () => Promise.resolve(new Response("secret", { status: 429 }))],
    ["a transport error", () => Promise.reject(new Error("fixture-key"))],
  ] as const)("hides the details of %s and tries no other service", async (_name, reply) => {
    request.mockImplementationOnce(reply);
    assert.deepEqual((await search()).fallbackNotes, ["keenable: search failed"]);
    assert.equal(request.mock.calls.length, 1);
  });

  it("times out after 8 seconds and stops when the caller cancels", async () => {
    const caller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout");
    request.mockImplementationOnce((_, init) => new Promise((_, reject) => {
      init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
      caller.abort();
    }));
    await assert.rejects(search(caller.signal), { name: "AbortError" });
    assert.deepEqual(timeout.mock.calls, [[8_000]]);
  });

  it("confirms before sending one test query", () => {
    const state = store.set({ search: { mode: "keenable" } }, []);
    const onTestSearch = vi.fn();
    const props = { state, onTestSearch, routes: { slots: [] }, upstreams: [], capabilities: [] };
    renderToStaticMarkup(h(I18nContext.Provider, { value: "en" },
      h(CapabilitiesDeck, props as unknown as ComponentProps<typeof CapabilitiesDeck>)));
    const button = header.mock.calls.find(([p]) => p.section === "search")![0].action.props;
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal("window", { confirm });
    button.onClick();
    assert.match(confirm.mock.calls[0]![0], /to Keenable\?/);
    assert.equal(onTestSearch.mock.calls.length, 0);
    button.onClick();
    assert.deepEqual(onTestSearch.mock.calls, [["TypeScript official site"]]);
  });
});
