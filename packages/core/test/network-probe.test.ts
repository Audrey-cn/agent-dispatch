import { Readable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { fetchUpstreamModels } from "../src/router/models-discovery.js";
import { detectSystemProxy, dispatchFetch, probeNetworkAdvice } from "../src/adapters/transport.js";

const request = vi.hoisted(() => vi.fn((..._args: unknown[]): unknown => {
  throw Error("Only recording transport destinations");
}));
vi.mock("node:http", () => ({request}));

it("sends only the origin on both network probes, preserving private paths and queries for the business request", async () => {
  const origin = "http://provider.invalid:8133";
  const url = origin + "/tenant/private-path/v1?api_key=private-tenant";
  const proxy = "http://127.0.0.1:1";
  const result = await probeNetworkAdvice(url, new AbortController().signal, proxy);
  expect(result?.reason).toBe("both_unreachable");
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[0]?.[0]).toEqual(new URL(origin));
  expect(request.mock.calls[0]?.[1]).toMatchObject({method:"HEAD",headers:{}});
  expect(request.mock.calls[1]?.[0]).toMatchObject({method:"HEAD",path:origin+"/"});
  expect(JSON.stringify(request.mock.calls)).not.toMatch(/private-|api_key/);
  await expect(dispatchFetch(url, { method:"GET" }, "direct")).rejects.toThrow(/Only recording/);
  expect(request.mock.calls[2]?.[0]).toEqual(new URL(url));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  request.mockReset();
});

const proxy = "http://127.0.0.1:1";
const origin = "http://provider.invalid";
const signal = new AbortController().signal;

type Sample = number | { status: number };
function simulate(...pings: Sample[]) {
  vi.useFakeTimers({ toFake: ["setTimeout", "performance"] });
  request.mockImplementation((...args: unknown[]) => {
    const response = args.at(-1) as (res: Readable) => void;
    const sample = pings.shift();
    if (sample === undefined || sample === -1) throw Error("Disconnected");
    const statusCode = typeof sample === "number" ? 204 : sample.status;
    return {
      on() {},
      end() {
        setTimeout(() => response(Object.assign(Readable.from([]), { statusCode, headers: {} })),
          typeof sample === "number" ? sample : 1);
      },
    };
  });
}

async function sample(mode: "auto" | "direct" | "system-proxy", ...pings: Sample[]) {
  simulate(...pings);
  const result = probeNetworkAdvice(origin, signal, proxy, mode);
  await vi.advanceTimersByTimeAsync(10_000);
  return result;
}

it("confirms two consecutive large advantages using only origin HEADs", async () => {
  expect(await sample("auto", 100, 300, 150, 450)).toMatchObject({
    recommended: "direct", reason: "direct_faster", directMs: 150, proxyMs: 450,
  });
  expect(request).toHaveBeenCalledTimes(4);
  for (const args of request.mock.calls) expect(args.at(-2)).toMatchObject({method: "HEAD"});
});

it.each([
  [100, 299], [500, 750], [100, 450, 450, 100], [100, 450, 100, 101], [-1, 200, 100, 200],
])("suppresses jitter, short outages and small wins (%s, %s)", async (...times: number[]) => {
  expect((await sample("auto", ...times))?.recommended).toBeUndefined();
});

it.each([401, 403, 407, 429, 500, 503])("never recommends an HTTP %s response", async status => {
  expect(await sample("auto", { status }, 700)).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(2);
});

it.each(["direct", "system-proxy"] as const)("keeps a working pinned %s route regardless of speed", async mode => {
  expect((await sample(mode, ...(mode === "direct" ? [1200, 10] : [10, 1200])))?.recommended).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(2);
});

it("allows the opposite route only if both HEADs and model discovery failed on the configured route", async () => {
  vi.stubEnv("HTTPS_PROXY", proxy);
  detectSystemProxy(true);
  // /models is issued in parallel with the first pair of HEAD requests.
  simulate(-1, 50, -1, -1, 100);
  const task = fetchUpstreamModels({baseUrl: origin, apiKey: "private", protocol: "openai", networkMode: "direct"}, signal);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await task).toMatchObject({
    ok: false, networkAdvice: { recommended: "system-proxy", reason: "direct_unreachable" },
  });
  expect(request).toHaveBeenCalledTimes(5);
});

it.each([200, 403, 429])("never overrides a reachable /models HTTP %s response with a HEAD outage", async status => {
  vi.stubEnv("HTTPS_PROXY", proxy);
  detectSystemProxy(true);
  simulate(-1, 50, -1, 100);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: [] }, { status })));
  const task = fetchUpstreamModels({baseUrl: origin, apiKey: "private", protocol: "openai"}, signal, "diagnostics");
  await vi.advanceTimersByTimeAsync(1_000);
  const result = await task;
  expect(result.networkAdvice).toBeUndefined();
  expect(result.latencyMs).toBeLessThan(50);
  if (status !== 200) expect(result.listingStatus).toBe(status);
});

it("does not promote a built-in catalog to verified /models access on HTTP 403", async () => {
  vi.stubEnv("HTTPS_PROXY", proxy);
  detectSystemProxy(true);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({error: "denied"}, { status: 403 })));
  const result = await fetchUpstreamModels({
    baseUrl: "http://token-plan-cn.xiaomimimo.com/v1", apiKey: "private", protocol: "openai",
  }, signal, "diagnostics");
  expect(result).toMatchObject({ok: false, models: [], listingStatus: 403});
  expect(result.networkAdvice).toBeUndefined();
});
