import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement as h, type ComponentProps, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import CapabilitiesDeck from "../../ui/src/components/CapabilitiesDeck";
import { I18nContext } from "../../ui/src/i18n";
import { applySearchPolicy } from "../src/capabilities/search-policy.js";
import type { ResolvedExecutionPlan } from "../src/types.js";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { dispatchFetch } from "../src/adapters/transport.js";
import { CapabilitySidecarStore } from "../src/capabilities/sidecars-store.js";
import { runExternalSearchCascade } from "../src/capabilities/web-search.js";

vi.mock("../src/adapters/transport.js", () => ({ dispatchFetch: vi.fn() }));

type HeaderProps = { section: string; action: ReactElement<{ onClick(): void; disabled: boolean }> };
const header = vi.hoisted(() => vi.fn((_props: HeaderProps) => null));
vi.mock("../../ui/src/components/capabilities/CapabilityHeader", () => ({ CapabilityHeader: header }));

describe("Monid web search", () => {
  const request = vi.mocked(dispatchFetch);
  let dir: string;
  let store: CapabilitySidecarStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dispatch-search-"));
    vi.stubEnv("MONID_API_KEY", "fixture-key");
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
    store.set({ search: { mode: "monid", maxResults: 2 } }, []);
    return runExternalSearchCascade("local gateway", store.get(), { tavily: "other" }, signal);
  }

  it("keeps native search by default and omits availability without a key", () => {
    vi.stubEnv("MONID_API_KEY", undefined);
    const status = store.getEffectiveStatus([]).search;
    assert.equal(status.activeTier, "native-auto");
    assert.equal("monidAvailable" in status, false);
    assert.equal(request.mock.calls.length, 0);
  });

  it("uses only the Monid key after selection and maps ranked snippets", async () => {
    assert.equal(store.getEffectiveStatus([]).search.activeTier, "native-auto");
    request.mockResolvedValueOnce(Response.json({
      output: { results: [{ title: "Dispatch", url: "https://example.org", text: "Gateway" }] },
    }));
    const result = await search();
    assert.equal(store.getEffectiveStatus([]).search.activeTier, "monid");
    assert.equal(request.mock.calls.length, 1);
    const [url, init] = request.mock.calls[0]!;
    assert.equal(url, "https://api.monid.ai/v1/run");
    assert.equal(init?.method, "POST");
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer fixture-key");
    assert.deepEqual(JSON.parse(String(init?.body)), {
      provider: "everyinfra", endpoint: "/web/search",
      input: { body: { keyword: "local gateway", limit: 2 } },
    });
    assert.deepEqual(result.results, [{ title: "Dispatch", url: "https://example.org", snippet: "Gateway" }]);
  });

  it("polls an accepted run without repeating the search", async () => {
    request.mockResolvedValueOnce(Response.json({ runId: "abc" }, { status: 202 }))
      .mockResolvedValueOnce(Response.json({ status: "COMPLETED", output: [] }));
    assert.deepEqual((await search()).fallbackNotes, ["monid: empty results"]);
    assert.equal(request.mock.calls[1]?.[0], "https://api.monid.ai/v1/runs/abc");
    assert.equal(request.mock.calls[1]?.[1]?.method, "GET");
  });

  it("handles EveryInfra errors without falling back", async () => {
    request.mockResolvedValueOnce(Response.json({
      status: "COMPLETED", providerResponse: { httpStatus: 429, error: "busy" },
    }));
    assert.deepEqual((await search()).fallbackNotes, ["monid: EveryInfra HTTP 429"]);
    assert.equal(request.mock.calls.length, 1);
  });

  it("confirms the saved service before sending one test query", () => {
    const state = store.set({ search: { mode: "monid" } }, []);
    const onTestSearch = vi.fn();
    const props = { state, onTestSearch, routes: { slots: [] }, upstreams: [], capabilities: [] };
    renderToStaticMarkup(h(I18nContext.Provider, { value: "en" },
      h(CapabilitiesDeck, props as unknown as ComponentProps<typeof CapabilitiesDeck>)));
    const button = header.mock.calls.find(([p]) => p.section === "search")![0].action.props;
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal("window", { confirm });
    assert.equal(button.disabled, false);
    button.onClick();
    assert.match(confirm.mock.calls[0]![0], /Monid .*model budget/);
    assert.equal(onTestSearch.mock.calls.length, 0);
    button.onClick();
    assert.deepEqual(onTestSearch.mock.calls, [["TypeScript official site"]]);
  });

  it.each(["auto", "off", "tavily", "monid"] as const)("respects %s and advertised tools", async mode => {
    if (mode !== "auto") store.set({ search: { mode, tavilyApiKey: "fixture" } }, []);
    const route = (choice: string) => {
      const body = { contents: [{ role: "user", parts: [{ text: "query" }] }], tools: [{ googleSearch: {} }],
        toolConfig: { functionCallingConfig: { mode: choice } } };
      const plan = { transformedBody: body, targets: [{ upstream: { protocol: "google-native" }, model: "main" }] };
      return applySearchPolicy({ body, slotId: "main", requestId: "test", audits: [], isStream: false,
        signal: new AbortController().signal }, plan as ResolvedExecutionPlan, store.get(), store, () => [], false, false);
    };
    assert.deepEqual(await route("AUTO"), mode === "off" ? {} : { pinModel: true });
    if (mode === "auto") assert.deepEqual(await route("ANY"), { pinModel: true });
    if (mode === "off") await assert.rejects(route("ANY"), /Gateway search is off/);
    assert.equal(request.mock.calls.length, 0);
    if (mode === "tavily") {
      request.mockResolvedValueOnce(Response.json({ results: [{ title: "Hit", url: "https://example.org" }] }));
      await route("ANY");
      assert.deepEqual(request.mock.calls.map(([url]) => url), ["https://api.tavily.com/search"]);
    }
  });

  it.each([
    [202, "{}", "missing run ID"], [429, "secret", "HTTP 429"],
    [200, "secret", "invalid response"], [200, "{}", "invalid response"],
    [200, '{"output":[{}]}', "invalid response"],
    [200, '{"status":"secret"}', "invalid response"],
  ] as const)("sanitizes HTTP %s (%s)", async (status, body, note) => {
    request.mockResolvedValueOnce(new Response(body, { status }));
    assert.deepEqual((await search()).fallbackNotes, ["monid: " + note]);
    assert.equal(request.mock.calls.length, 1);
  });

  it("does not disclose transport errors or try another key", async () => {
    request.mockRejectedValueOnce(new Error("Bearer fixture-key"));
    assert.deepEqual((await search()).fallbackNotes, ["monid: search failed"]);
    assert.equal(request.mock.calls.length, 1);
  });

  it.each(["FAILED", "BLOCKED", "STOPPED", "TIMED_OUT"])("stops on %s", async status => {
    request.mockResolvedValueOnce(Response.json({ runId: "abc" }, { status: 202 }))
      .mockResolvedValueOnce(Response.json({ status, message: "secret" }));
    assert.deepEqual((await search()).fallbackNotes, ["monid: run " + status]);
    assert.deepEqual(request.mock.calls.map(([, init]) => init?.method), ["POST", "GET"]);
  });

  it.each(["submission", "delay", "poll", "deadline"])("stops during %s without replay", async phase => {
    const caller = new AbortController();
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    if (phase !== "submission") request.mockResolvedValueOnce(Response.json({ runId: "abc" }, { status: 202 }));
    request.mockImplementationOnce((_, init) => new Promise((_, reject) => {
      init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
      (phase === "deadline" ? deadline : caller).abort();
    }));
    const result = search(caller.signal);
    if (phase === "delay") setImmediate(() => caller.abort());
    if (phase === "deadline") assert.deepEqual((await result).fallbackNotes, ["monid: search timed out"]);
    else await assert.rejects(result, { name: "AbortError" });
    assert.deepEqual(timeout.mock.calls, [[8_000]]);
    const polling = phase === "poll" || phase === "deadline";
    assert.deepEqual(request.mock.calls.map(([, init]) => init?.method), polling ? ["POST", "GET"] : ["POST"]);
    if (polling) assert.equal(request.mock.calls[0]![1]?.signal, request.mock.calls[1]![1]?.signal);
  });
});
