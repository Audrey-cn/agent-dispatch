import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { dispatchFetch } from "../src/adapters/transport.js";
import { CapabilitySidecarStore } from "../src/capabilities/sidecars-store.js";
import { runExternalSearchCascade } from "../src/capabilities/web-search.js";

vi.mock("../src/adapters/transport.js", () => ({ dispatchFetch: vi.fn() }));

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
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  function search() {
    store.set({ search: { mode: "monid", maxResults: 2 } }, []);
    return runExternalSearchCascade("local gateway", store.get(), {}, new AbortController().signal);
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
    assert.deepEqual((await search()).fallbackNotes, ["monid: search failed"]);
    assert.equal(request.mock.calls.length, 1);
  });
});
