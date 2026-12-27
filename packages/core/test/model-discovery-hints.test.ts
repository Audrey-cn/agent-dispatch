import { afterEach, expect, it, vi } from "vitest";
import { fetchUpstreamModels } from "../src/router/models-discovery.js";
import * as transport from "../src/adapters/transport.js";
import type { UpstreamProtocol } from "../src/types.js";

afterEach(() => vi.restoreAllMocks());

function catalog(protocol: UpstreamProtocol, pages: Array<{ status?: number; data: unknown }>, baseUrl = "https://catalog.invalid") {
  vi.spyOn(transport, "probeNetworkAdvice").mockResolvedValue(undefined);
  const searches: string[] = [];
  const request = vi.spyOn(transport, "dispatchFetch").mockImplementation(async url => {
    searches.push(new URL(url).search);
    const page = pages.shift();
    if (!page) throw Error("Unexpected request");
    return Response.json(page.data, { status: page.status ?? 200 });
  });
  return { request, searches, result: fetchUpstreamModels({ protocol, baseUrl, apiKey: "private" }) };
}

it("uses only Gemini limits on each page, without per-model lookups, inferred features or raw flags", async () => {
  const {request, searches, result} = catalog("google-native", [
    { data: { models: [{name: "models/test", inputTokenLimit: 1048576, outputTokenLimit: 65536,
      thinking: true, supportsImages: true, defaultEffort: "max", capabilities: { secret: "private" }}], nextPageToken: "page2" } },
    { data: { models: [{name: "models/second", inputTokenLimit: 32000, outputTokenLimit: 90000}] } },
  ]);
  const summary = await result;
  expect(summary.models.map(m => [m.id, m.hint])).toEqual([
    ["test", {maxTokens: 1048576, maxOutputTokens: 65536}], ["second", {maxTokens: 32000}],
  ]);
  expect(JSON.stringify(summary)).not.toContain("private");
  expect(request).toHaveBeenCalledTimes(2);
  expect(searches).toEqual(["", "?pageToken=page2"]);
});

it("stops when Gemini repeats a pagination cursor", async () => {
  const { request, searches, result } = catalog("google-native", [
    { data: { models: [{ name: "models/first" }], nextPageToken: "repeat" } },
    { data: { models: [{ name: "models/second" }], nextPageToken: "repeat" } },
  ]);
  const summary = await result;
  expect(summary).toMatchObject({
    ok: false,
    models: [],
    totalCount: 0,
    error: "Upstream returned an invalid model list cursor",
  });
  expect(request).toHaveBeenCalledTimes(2);
  expect(searches).toEqual(["", "?pageToken=repeat"]);
});

it.each([0, false])("rejects a non-string Gemini pagination cursor (%s)", async cursor => {
  const { request, result } = catalog("google-native", [
    { data: { models: [{ name: "models/first" }], nextPageToken: "page2" } },
    { data: { models: [{ name: "models/second" }], nextPageToken: cursor } },
  ]);
  expect(await result).toMatchObject({
    ok: false,
    models: [],
    totalCount: 0,
    error: "Upstream returned an invalid model list cursor",
  });
  expect(request).toHaveBeenCalledTimes(2);
});

it.each(["", null])("accepts an absent Gemini pagination token (%s) as the end of the catalog", async cursor => {
  const { request, result } = catalog("google-native", [
    { data: { models: [{ name: "models/first" }], nextPageToken: cursor } },
  ]);
  expect(await result).toMatchObject({ ok: true, totalCount: 1 });
  expect(request).toHaveBeenCalledTimes(1);
});

it("stops when Anthropic repeats a pagination cursor", async () => {
  const { request, searches, result } = catalog("anthropic", [
    { data: { data: [{ id: "anthropic-first" }], has_more: true, last_id: "repeat" } },
    { data: { data: [{ id: "anthropic-second" }], has_more: true, last_id: "repeat" } },
  ]);
  const summary = await result;
  expect(summary).toMatchObject({
    ok: false,
    models: [],
    totalCount: 0,
    error: "Upstream returned an invalid model list cursor",
  });
  expect(request).toHaveBeenCalledTimes(2);
  expect(searches).toEqual(["", "?after_id=repeat"]);
});

it("distinguishes Anthropic output max_tokens from ambiguous generic max_tokens", async () => {
  const { request, result } = catalog("anthropic", [
    { data: { data: [{id: "a", max_input_tokens: 200000, max_tokens: 32000}] } },
  ]);
  expect((await result).models[0]?.hint).toEqual({maxTokens: 200000, maxOutputTokens: 32000});
  expect(request).toHaveBeenCalledTimes(1);
});

it.each(["openai", "openai-responses"] as const)("accepts explicit numeric windows in %s without importing unrelated fields", async protocol => {
  const {request, result} = catalog(protocol, [{data: {data: [
    {id: "router", context_length: 128000, top_provider: { context_length: 64000, max_completion_tokens: 32000, secret: "private" }},
    {id: "top", top_provider: { context_length: 65536, max_completion_tokens: 4096 }},
    {id: "explicit", context_window: 1024, max_output_tokens: 1},
    {id: "max", max_context_length: 10_000_000, max_completion_tokens: 1_000_000},
    {id: "independent", output_token_limit: 8192},
    {id: "opaque", max_tokens: 65536, maxTokens: 65536, capabilities: {context_length: 1024},
      architecture: {input_modalities: ["image"]}, supported_parameters: ["reasoning"], hidden: "private"},
  ]}}]);
  const models = (await result).models;
  expect(models.map(m => m.hint)).toEqual([
    {maxTokens: 128000, maxOutputTokens: 32000}, {maxTokens: 65536, maxOutputTokens: 4096},
    {maxTokens: 1024, maxOutputTokens: 1}, {maxTokens: 10_000_000, maxOutputTokens: 1_000_000},
    {maxOutputTokens: 8192}, undefined,
  ]);
  expect(models.at(-1)).not.toHaveProperty("hint");
  expect(JSON.stringify(models)).not.toContain("private");
  expect(request).toHaveBeenCalledTimes(1);
});

it("ignores bad bounds, type coercion, invalid nesting and unknown arguments without breaking the list", async () => {
  const { result } = catalog("openai", [{ data: { data: [
    { id: "small", context_window: 1023, max_output_tokens: 0 },
    { id: "large", context_window: 10_000_001, max_output_tokens: 1_000_001 },
    { id: "fractional", context_length: 16384.5, max_completion_tokens: 4.5 },
    { id: "coerced", context_length: "32768", max_completion_tokens: true, top_provider: [] },
    { id: "malformed", top_provider: "no", max_output_tokens: null },
    { id: "inconsistent", context_window: 16384, max_output_tokens: 16385 },
  ] } }]);
  expect((await result).models.map(m => m.hint)).toEqual([undefined, undefined, undefined, undefined, undefined, { maxTokens: 16384 }]);
});

it.each([
  ["anthropic", "https://api.deepseek.com/anthropic", "/models"],
  ["anthropic", "https://opencode.ai/inference/go/anthropic", "/inference/go/v1/models"],
  ["openai", "https://opencode.ai/inference/go/openai/v1", "/inference/go/v1/models"],
  ["openai", "https://opencode.ai/inference/openai/v1", "/inference/v1/models"],
] as const)("uses the declared catalog on the same origin once for %s %s", async (protocol, baseUrl, path) => {
  const { request, result } = catalog(protocol, [
    { data: { data: [{id: "a", context_length: 32768, max_tokens: 999}] } },
  ], baseUrl);
  expect((await result).models[0]?.hint).toEqual({maxTokens: 32768});
  expect(request).toHaveBeenCalledTimes(1);
  expect(String(request.mock.calls[0]![0])).toBe(new URL(path, baseUrl).href);
});

it("does not send credentials to a guessed sibling path on unknown services", async () => {
  const {request, result} = catalog("anthropic", [{status:404,data:{}}], "https://catalog.invalid/anthropic");
  expect(await result).toMatchObject({ok:false,unsupportedListing:true,models:[]});
  expect(request).toHaveBeenCalledTimes(1);
});

it.each(["https://catalog.invalid/xiaomimimo.com", "https://notminimax.io", "https://ark.cn-beijing.volces.com.example.org"])(
  "does not use a built-in catalog for a path or similar host on %s", async baseUrl => {
    const { request, result } = catalog("openai", [{status: 403, data: {}}], baseUrl);
    expect(await result).toMatchObject({ok: false, models: []});
    expect(request).toHaveBeenCalledTimes(1);
  },
);

it("does not return guessed IDs or limits as an actual provider listing", async () => {
  const {result} = catalog("openai", [{status: 404, data: {}}], "https://token-plan-cn.xiaomimimo.com/v1");
  const summary = await result;
  expect(summary.unsupportedListing).toBe(true);
  expect(summary.ok).toBe(false);
  expect(summary.models).toEqual([]);
});

it("never reuses a masked key from a different Ark plan at the same origin",async()=>{
  const {validateUpstreams}=await import("../src/router/store.js");
  const profile={id:"u",name:"Fixture",protocol:"anthropic",enabled:true,
    baseUrl:"https://ark.cn-beijing.volces.com/api/coding",apiKey:"existing",apiKeys:["existing","second"]};
  const before=validateUpstreams({version:1,upstreams:[profile]});
  const next={...profile,baseUrl:"https://ark.cn-beijing.volces.com/api/plan",apiKey:undefined,apiKeys:undefined};
  const result=validateUpstreams({version:1,upstreams:[next]},before);
  expect(result.upstreams[0]).toMatchObject({apiKey:"",enabled:false,repair:["apiKey"]});
  expect(JSON.stringify(result)).not.toMatch(/existing|second/);
});
