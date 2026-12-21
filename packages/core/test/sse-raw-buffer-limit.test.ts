import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SANITIZER_FLAGS, executeAdapter, executeWithFailover, type AdapterContext, type TopologyContext, type UpstreamProfile } from "../src/index.js";
import { events as sseEvents } from "../src/adapters/shared.js";
import { ResilientSseParser } from "../src/sanitizer/index.js";

// The limit counts UTF-16 code units before a physical LF (including CR).
const LIMIT = 16 * 1024 * 1024;
const CHUNK_SIZE = 1024 * 1024;
const encoder = new TextEncoder();
const limitMessage = "Upstream SSE line exceeds the raw buffer limit";

function oversizedResponse(prefix = "") {
  const chunk = encoder.encode("x".repeat(CHUNK_SIZE));
  const cancel = vi.fn();
  let pulls = 0;
  const response = new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls++;
      if (pulls === 1) controller.enqueue(encoder.encode(prefix + "data: "));
      else if (pulls <= 1 + LIMIT / CHUNK_SIZE) controller.enqueue(chunk);
      else throw new Error("Read beyond the raw line limit");
    },
    cancel,
  }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } });
  return { response, cancel, pulls: () => pulls };
}

afterEach(() => vi.restoreAllMocks());

describe("raw SSE line budget", () => {
  it("rejects an unterminated line as soon as it exceeds the limit, and stays failed", () => {
    const parser = new ResilientSseParser();
    const chunk = "x".repeat(CHUNK_SIZE);
    for (let i = 0; i < LIMIT / CHUNK_SIZE; i++) expect(parser.push(chunk)).toEqual([]);
    expect(() => parser.push("x")).toThrow(limitMessage);
    expect(() => parser.push("\ndata: [DONE]\n")).toThrow(limitMessage);
    expect(() => parser.flush()).toThrow(limitMessage);
  });

  it("rejects an oversized complete physical line even with a newline in the same chunk", () => {
    const parser = new ResilientSseParser();
    expect(() => parser.push(":" + "x".repeat(LIMIT) + "\n")).toThrow(limitMessage);
  });

  it("accepts exactly the limit with split CRLF and a later valid frame", () => {
    const parser = new ResilientSseParser();
    expect(parser.push(":" + "x".repeat(LIMIT - 2) + "\r")).toEqual([]);
    expect(parser.push('\ndata: {"ok":true}\n\ndata: [DONE]\n')).toEqual([
      { type: "data", payload: '{"ok":true}' }, { type: "done" },
    ]);
  });

  it("does not treat the combined size of several bounded lines as a line overflow", () => {
    const parser = new ResilientSseParser();
    const comment = ":" + "x".repeat(LIMIT / 2) + "\n";
    expect(parser.push(comment + comment + 'data: {"ok":true}\n')).toEqual([
      { type: "data", payload: '{"ok":true}' },
    ]);
  });

  it("rejects an oversized raw event promptly, cancels the reader and does not signal completion", async () => {
    const fixture = oversizedResponse('data: {"previous":true}\n\n');
    const onDone = vi.fn();
    const seen: unknown[] = [];
    const collect = async () => {
      for await (const frame of sseEvents(fixture.response, onDone)) seen.push(frame);
    };
    await expect(collect()).rejects.toMatchObject({ statusCode: 502, message: limitMessage });
    expect(seen).toEqual([{ previous: true }]);
    expect(fixture.pulls()).toBe(1 + LIMIT / CHUNK_SIZE);
    expect(fixture.cancel).toHaveBeenCalledTimes(1);
    expect(onDone).not.toHaveBeenCalled();
    expect(fixture.response.body?.locked).toBe(false);
  });
});

const partialTool = {
  openai: { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call", type: "function", function: { name: "save", arguments: "{" } }] } }] },
  "openai-responses": { type: "response.output_item.added", output_index: 0,
    item: { type: "function_call", id: "fc", call_id: "call", name: "save", arguments: "", status: "in_progress" } },
  anthropic: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call", name: "save", input: {} } },
  "google-native": { candidates: [{ index: 0, content: { role: "model", parts: [{ functionCall: { name: "save", args: { key: "item" } } }] } }] },
} as const;

it.each(["openai", "openai-responses", "anthropic", "google-native"] as const)(
  "aborts oversized %s SSE responses without releasing a pending tool", async protocol => {
    const fixture = oversizedResponse("data: " + JSON.stringify(partialTool[protocol]) + "\n\n");
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected second request"))
      .mockResolvedValueOnce(fixture.response);
    const writes: string[] = [];
    const ctx: AdapterContext = {
      upstream: { protocol, name: "fixture", id: "fixture", enabled: true, apiKey: "fixture",
        baseUrl: "https://fixture.invalid", sanitizer: { ...DEFAULT_SANITIZER_FLAGS } },
      model: "fixture", isStream: true, options: {}, audits: [], signal: new AbortController().signal,
      body: { contents: [{ role: "user", parts: [{ text: "test" }] }], tools: [{ functionDeclarations: [{
        name: "save", parameters: { type: "OBJECT", properties: { key: { type: "STRING" } }, required: ["key"] },
      }] }] },
      onFirstChunk() {}, async writeSse(chunk) { writes.push(String(chunk)); },
    };
    await expect(executeAdapter(ctx)).rejects.toMatchObject({ statusCode: 502, message: limitMessage });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fixture.cancel).toHaveBeenCalledTimes(1);
    expect(writes.join("")).not.toContain('"functionCall"');
    expect(writes.join("")).not.toContain('"finishReason"');
  },
);

it.each(["slot", "global"] as const)("does not replay an accepted POST after SSE overflow (%s backup)", async mode => {
  const fixture = oversizedResponse();
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected second request"))
    .mockResolvedValueOnce(fixture.response);
  const target = (id: string) => {
    const upstream: UpstreamProfile = { id, name: id, protocol: "openai", enabled: true, apiKey: "fixture",
      baseUrl: "https://fixture.invalid", sanitizer: { ...DEFAULT_SANITIZER_FLAGS } };
    return { model: id, upstream, backup: id === "backup" };
  };
  const primary = target("primary");
  const backup = target("backup");
  const ctx: TopologyContext = {
    requestId: "fixture", slotId: "fixture", isStream: true, signal: new AbortController().signal,
    audits: [], body: { contents: [{ role: "user", parts: [{ text: "test" }] }] },
  };
  await expect(executeWithFailover(ctx, {
    targets: mode === "slot" ? [primary, backup] : [primary], transformedBody: ctx.body,
  }, {
    attempts: [], retryBaseMs: 0, globalBackup: mode === "global" ? backup : undefined,
    onFirstChunk() {}, async writeSse() {},
  })).rejects.toMatchObject({ statusCode: 502, message: limitMessage });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fixture.cancel).toHaveBeenCalledTimes(1);
  expect(ctx.audits.some(audit => audit.rule === "replay_blocked")).toBe(true);
});
