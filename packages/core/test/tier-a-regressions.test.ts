import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_SANITIZER_FLAGS, executeWithFailover, type TopologyContext, type UpstreamProfile } from "../src/index.js";
import { requireOk } from "../src/adapters/shared.js";
import * as adapters from "../src/adapters/index.js";
import { UpstreamKeyPool } from "../src/router/key-pool.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function execute(body: TopologyContext["body"], protocol: UpstreamProfile["protocol"] = "openai", sanitizeSchema = true) {
  const upstream: UpstreamProfile = {
    id: "fixture", name: "fixture", protocol, baseUrl: "https://fixture.invalid/v1",
    enabled: true, apiKey: "fixture-key", sanitizer: { ...DEFAULT_SANITIZER_FLAGS, sanitizeSchema },
  };
  const ctx: TopologyContext = {
    requestId: "fixture", slotId: "slot", isStream: false, signal: new AbortController().signal, audits: [], body,
  };
  const keyPool = new UpstreamKeyPool();
  const hardFailure = vi.spyOn(keyPool, "recordHardFailure");
  const result = executeWithFailover(ctx, { targets: [{ upstream, model: "fixture" }], transformedBody: body }, {
    keyPool, attempts: [], maxTransientRetries: 0, onFirstChunk() {}, async writeSse() {},
  });
  return { result, hardFailure, audits: ctx.audits };
}

it.each([
  [403, "", 16, false], [403, "", 1, true],
  [401, "", 16, true], [402, "payload", 16, true],
] as const)("classifies HTTP %i (%j, %i turns) without replay", async (status, detail, turns, hard) => {
  const fetch = vi.fn(async () => new Response(detail, { status }));
  vi.stubGlobal("fetch", fetch);
  const contents = Array.from({ length: turns }, () => ({ role: "user" as const, parts: [{ text: "test" }] }));
  const { result, hardFailure } = execute({ contents });
  await expect(result).rejects.toMatchObject({ statusCode: status });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(hardFailure).toHaveBeenCalledTimes(hard ? 1 : 0);
});

it("suppresses a bare 403 alert for a single large request", async () => {
  vi.stubGlobal("fetch", async () => new Response("", { status: 403 }));
  const { result, hardFailure } = execute({ contents: [{ role: "user", parts: [{ text: "a".repeat(128000) }] }] });
  await expect(result).rejects.toMatchObject({ statusCode: 403 });
  expect(hardFailure).not.toHaveBeenCalled();
});

it.each([401, 403])("keeps HTTP %i credentials out of error messages", async status => {
  const response = Response.json({ error: "invalid key fixture-secret" }, { status });
  await expect(requireOk(response)).rejects.toMatchObject({
    statusCode: status, message: "Upstream returned HTTP " + status, isContextOverflow: false,
  });
});

it("classifies a short context overflow 403 without echoing its body or marking the key invalid", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ error: "context_length_exceeded", secret: "fixture-key" }, { status: 403 }));
  const { result, hardFailure } = execute({ contents: [{ role: "user", parts: [{ text: "test" }] }] });
  await expect(result).rejects.toMatchObject({
    statusCode: 403, message: "Upstream returned HTTP 403", isContextOverflow: true,
  });
  expect(hardFailure).not.toHaveBeenCalled();
});

// Exercise topology directly with detailed errors from an adapter.
it.each([
  ["context_length_exceeded", false], ["token limit", false], ["payload too large", false],
  ["model-not-allowed", false], ["invalid API key token", true], ["account quota", true],
  ["permission denied for model", true],
] as const)("classifies adapter 403 detail %j", async (detail, hard) => {
  const adapter = vi.spyOn(adapters, "executeAdapter").mockRejectedValue(new adapters.UpstreamError(403, detail));
  const { result, hardFailure } = execute({ contents: [{ role: "user", parts: [{ text: "test" }] }] });
  await expect(result).rejects.toMatchObject({ statusCode: 403 });
  expect(adapter).toHaveBeenCalledTimes(1);
  expect(hardFailure).toHaveBeenCalledTimes(hard ? 1 : 0);
});

it.each([true, false])("normalizes Gemini enums only with schema sanitation enabled (%s)", async enabled => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ candidates: [] }));
  vi.stubGlobal("fetch", fetch);
  const schema = { type: "object", properties: {
    level: { type: "integer", enum: [1, 2] },
    flags: { type: "array", items: { type: "boolean", enum: [true, false, null, {}] } },
  } };
  const body = {
    contents: [{ role: "user" as const, parts: [{ text: "test" }] }],
    tools: [{ functionDeclarations: [{ name: "a", parameters: schema }, { name: "b", parametersJsonSchema: schema }] }],
  };
  const { result, audits } = execute(body, "google-native", enabled);
  await result;
  const sent = JSON.parse(String(fetch.mock.calls[0]![1].body));
  const expected = enabled ? { type: "object", properties: {
    level: { type: "string", enum: ["1", "2"] },
    flags: { type: "array", items: { type: "string", enum: ["true", "false"] } },
  } } : schema;
  expect(sent.tools[0].functionDeclarations).toEqual([{ name: "a", parameters: expected }, { name: "b", parametersJsonSchema: expected }]);
  expect(audits.some(a => a.rule === "schema_cleanup")).toBe(enabled);
  expect(schema.properties.level.enum).toEqual([1, 2]);
});
