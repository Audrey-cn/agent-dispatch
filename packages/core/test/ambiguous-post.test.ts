import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SANITIZER_FLAGS, executeAdapter, executeWithFailover, type AdapterContext, type TopologyContext, type UpstreamProfile,
} from "../src/index.js";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); });

function answer(res: ServerResponse) {
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
    choices: [{ message: { content: "done" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  }));
}

async function fixture(primary: (res: ServerResponse, count: number) => void, mode: "slot" | "global" | "none" = "slot") {
  const calls: string[] = [];
  // Record only fully received HTTP bodies, including a POST whose socket is then lost.
  const server = createServer((req, res) => {
    let wire = "";
    req.setEncoding("utf8");
    req.on("data", part => { wire += part; });
    req.on("end", () => {
      const { model } = JSON.parse(wire);
      calls.push(model);
      if (model === "primary") primary(res, calls.length);
      else answer(res);
    });
  });
  cleanup.push(() => { server.close(); server.closeAllConnections(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Missing local fixture");
  const baseUrl = "http://127.0.0.1:" + address.port;
  function target(id: string) {
    const upstream: UpstreamProfile = {
      id, name: id, protocol: "openai", enabled: true, apiKey: "fixture", networkMode: "direct",
      baseUrl, sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
    };
    return { model: id, upstream, backup: id === "backup" };
  }
  const ctx: TopologyContext = {
    requestId: "fixture", slotId: "fixture", isStream: false, signal: new AbortController().signal, audits: [],
    // Deliberately compactable to catch overflow recovery attempted on an ambiguous 504.
    body: { contents: [
      { role: "user", parts: [{ text: "first" }] },
      { role: "model", parts: [{ thought: true, text: "draft" }, { text: "answer" }] },
      { role: "user", parts: [{ text: "next" }] },
    ] },
  };
  const main = target("primary");
  const backup = target("backup");
  const execute = () => executeWithFailover(ctx, {
    targets: mode === "slot" ? [main, backup] : [main], transformedBody: ctx.body,
  }, {
    attempts: [], retryBaseMs: 0, globalBackup: mode === "global" ? backup : undefined,
    onFirstChunk() {}, async writeSse() {},
  });
  return { main, calls, execute };
}

describe("an ambiguous POST does not authorize another generation", () => {
  it.each([408, 500, 502, 504])("never replays HTTP %i via emergency compaction or another slot target", async status => {
    const t = await fixture(res => { res.writeHead(status).end("gateway timeout: context window"); });
    await expect(t.execute()).rejects.toMatchObject({ statusCode: status });
    expect(t.calls).toEqual(["primary"]);
  });
  it.each(["none", "slot", "global"] as const)("does not replay a dropped response (backup: %s)", async mode => {
    const t = await fixture(res => { res.destroy(); }, mode);
    await expect(t.execute()).rejects.toMatchObject({ statusCode: 502 });
    expect(t.calls).toEqual(["primary"]);
  });
  it("blocks backup after timing out waiting for an already submitted request", async () => {
    const t = await fixture(() => {});
    t.main.upstream.ttfbTimeoutMs = 250;
    await expect(t.execute()).rejects.toMatchObject({ statusCode: 504 });
    expect(t.calls).toEqual(["primary"]);
  });
  it("does not reuse a previous explicit rejection after the corrected POST loses its reply", async () => {
    const t = await fixture((res, count) => {
      if (count === 1) res.writeHead(400).end("context_length_exceeded");
      else res.destroy();
    });
    await expect(t.execute()).rejects.toMatchObject({ statusCode: 502 });
    expect(t.calls).toEqual(["primary", "primary"]);
  });
  it("recovers a confirmed context rejection on the primary before reaching for a backup", async () => {
    const t = await fixture((res, count) => {
      if (count === 1) res.writeHead(400).end("context_length_exceeded");
      else answer(res);
    });
    await expect(t.execute()).resolves.toMatchObject({ usage: { totalTokenCount: 5 } });
    expect(t.calls).toEqual(["primary", "primary"]);
  });
  it.each([429, 503])("still allows one authorized backup after an explicit HTTP %i rejection", async status => {
    const t = await fixture(res => { res.writeHead(status).end("overloaded"); });
    await expect(t.execute()).resolves.toMatchObject({ usage: { totalTokenCount: 5 } });
    expect(t.calls).toEqual(["primary", "backup"]);
  });
});

describe("Anthropic compatibility repairs", () => {
  function run(rejections: string[], cache = true) {
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      const error = rejections.shift();
      if (error) return new Response(error, { status: 400 });
      return Response.json({ content: [{ type: "text", text: "done" }], stop_reason: "end_turn" });
    });
    cleanup.push(() => { fetch.mockRestore(); });
    const ctx: AdapterContext = {
      model: "fixture", isStream: false, signal: new AbortController().signal, audits: [], options: {},
      upstream: { id: "fixture", name: "fixture", protocol: "anthropic", apiKey: "fixture", enabled: true,
        baseUrl: "https://fixture.invalid", sanitizer: { ...DEFAULT_SANITIZER_FLAGS, autoPromptCaching: cache } },
      body: { contents: [
        { role: "user", parts: [{ text: "test" }] },
        { role: "model", parts: [{ functionCall: { name: "save", args: {}, id: "slot1" } }] },
        { role: "user", parts: [{ functionResponse: { name: "save", id: "slot1", response: { ok: true } } }] },
      ] },
      onFirstChunk() {}, async writeSse() {},
    };
    return { execute: () => executeAdapter(ctx), fetch };
  }
  it.each([true, false])("returns the original unrelated 400 without patching or re-reading (cache: %s)", async cache => {
    const t = run(["unknown model"], cache);
    await expect(t.execute()).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining("unknown model") });
    expect(t.fetch).toHaveBeenCalledTimes(1);
  });
  it("does not add a thinking block after an unrelated second rejection", async () => {
    const t = run(["unsupported field cache_control", "unknown model"]);
    await expect(t.execute()).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining("unknown model") });
    expect(t.fetch).toHaveBeenCalledTimes(2);
  });
  it("applies two independent repairs only after explicit rejections", async () => {
    const t = run(["unsupported field cache_control", "expected thinking block before tool_use"]);
    await t.execute();
    expect(t.fetch).toHaveBeenCalledTimes(3);
    const payloads = t.fetch.mock.calls.map(([, init]) => String(init?.body));
    expect(payloads[0]).toContain("cache_control");
    expect(payloads[1]).not.toContain("cache_control");
    expect(payloads[1]).not.toContain('"type":"thinking"');
    expect(payloads[2]).toContain('"type":"thinking"');
    expect(payloads[2]).not.toContain("cache_control");
  });
});
