import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SANITIZER_FLAGS, executeAdapter, type AdapterContext, type GenAIStreamFrame } from "../src/index.js";

const usage = { input_tokens: 7, output_tokens: 4 };
const args = '{"key":"item"}';
const item = { type: "function_call", id: "fc_1", call_id: "call_1", name: "save", arguments: args };
const start = { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call_1", name: "save", input: {} } };
const stop = { type: "content_block_stop", index: 0 };
const done = { type: "response.output_item.done", output_index: 0, item };
const streams = {
  anthropic: {
    text: { type: "content_block_delta", delta: { type: "text_delta", text: "working" } },
    begin: start,
    delta: (partial_json: string) => ({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json } }),
    close: stop,
    finish: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage },
    fail: { type: "error", error: { message: "stream failed" } },
    truncated: { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage },
  },
  "openai-responses": {
    text: { type: "response.output_text.delta", delta: "working" },
    begin: { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", status: "in_progress" } },
    delta: (delta: string) => ({ type: "response.function_call_arguments.delta", output_index: 0, delta }),
    close: { ...done, item: { type: item.type, id: item.id } },
    finish: { type: "response.completed", response: { usage } },
    fail: { type: "response.failed", response: { status: "failed" } },
    truncated: { type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" }, usage } },
  },
};
function run(protocol: keyof typeof streams | "google-native", events: unknown[], isStream = true, wire?: string) {
  const frames: GenAIStreamFrame[] = [];
  const progress = vi.fn();
  const settle = vi.fn();
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected second request"))
    .mockResolvedValueOnce(isStream ? new Response(wire ?? events.map(x => "data: " + JSON.stringify(x) + "\n\n").join("")) : Response.json(events[0]));
  const ctx: AdapterContext = {
    upstream: { protocol, name: "fixture", id: "fixture", enabled: true, apiKey: "fixture",
      baseUrl: "https://fixture.invalid", sanitizer: { ...DEFAULT_SANITIZER_FLAGS } },
    model: "fixture", isStream, options: {}, audits: [], signal: new AbortController().signal,
    body: { contents: [{ role: "user", parts: [{ text: "test" }] }], tools: [{ functionDeclarations: [{
      name: "save", parameters: { type: "OBJECT", properties: { key: { type: "STRING" } }, required: ["key"] },
    }] }] },
    onFirstChunk() {}, onStreamProgress: progress, meter: () => settle,
    async writeSse(chunk) { frames.push(JSON.parse(String(chunk).slice(6))); },
  };
  const parts = () => frames.flatMap(f => f.candidates?.flatMap(c => c.content?.parts ?? []) ?? []);
  const tools = () => parts().flatMap(p => p.functionCall ?? []);
  return { execute: () => executeAdapter(ctx), frames, parts, tools, fetch, progress, settle, audits: ctx.audits };
}
afterEach(() => { vi.restoreAllMocks(); });

it.each([
  ["anthropic", { content: [start.content_block], stop_reason: "max_tokens", usage }],
  ["openai-responses", { output: [item], status: "incomplete", usage }],
  ["openai-responses", { output: [item], status: "failed", usage }],
  ["openai-responses", { output: [{ ...item, status: "incomplete" }], status: "completed", usage }],
  ["google-native", { candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [
    { functionCall: { name: "save", args: { key: "item" } } },
  ] } }], usageMetadata: { totalTokenCount: 11 } }],
] as const)("blocks unfinished %s nonstream tools and settles known usage exactly once", async (protocol, result) => {
  const t = run(protocol, [result], false);
  await expect(t.execute()).rejects.toMatchObject({ statusCode: 502 });
  expect(t.audits.some(a => a.rule === "tool_arguments_missing")).toBe(true);
  expect(t.fetch).toHaveBeenCalledTimes(1);
  expect(t.settle).toHaveBeenCalledTimes(1);
  expect(t.settle).toHaveBeenCalledWith(502, expect.objectContaining({ totalTokenCount: 11 }));
});

it("accepts complete Responses tools without optional status fields", async () => {
  const t = run("openai-responses", [{ output: [item], usage }], false);
  const { response } = await t.execute();
  expect(JSON.stringify(response)).toContain('"functionCall"');
});

describe.each(["anthropic", "openai-responses"] as const)("%s streamed tool completion", protocol => {
  const f = streams[protocol];
  const closed = [f.begin, f.delta(args), f.close];
  it.each(["eof", "error", "truncation"] as const)("withholds a closed block on %s and never replays", async reason => {
    const tail = reason === "eof" ? [] : [reason === "error" ? f.fail : f.truncated];
    const t = run(protocol, [f.text, ...closed, ...tail]);
    await expect(t.execute()).rejects.toMatchObject({ statusCode: 502 });
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(t.parts()).toEqual([{ text: "working" }]);
    expect(t.frames.some(frame => frame.candidates?.some(c => c.finishReason))).toBe(false);
    if (reason === "truncation") expect(t.settle).toHaveBeenCalledWith(502, expect.objectContaining({ totalTokenCount: 11 }));
  });
  it("rejects a terminal frame with a tool still open", async () => {
    const t = run(protocol, [f.begin, f.delta(args), f.finish]);
    await expect(t.execute()).rejects.toMatchObject({ statusCode: 502 });
    expect(t.tools()).toEqual([]);
  });
  it("will not silently close a partial argument string even if a stop frame arrives", async () => {
    const t = run(protocol, [f.begin, f.delta('{"key":"unfinished'), f.close, f.finish]);
    await expect(t.execute()).rejects.toMatchObject({ statusCode: 502 });
    expect(t.tools()).toEqual([]);
    expect(t.settle).toHaveBeenCalledWith(502, expect.objectContaining({ totalTokenCount: 11 }));
  });
  it("releases a single tool with its terminal frame, counting only nonempty argument progress", async () => {
    const t = run(protocol, [f.text, f.begin, f.delta(""), f.delta('{"key":'), f.delta('"item"}'), f.close, f.finish]);
    await expect(t.execute()).resolves.toMatchObject({ usage: { totalTokenCount: 11 } });
    expect(t.progress).toHaveBeenCalledTimes(2);
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(t.tools()).toEqual([{ id: "call_1", name: "save", args: { key: "item" } }]);
    expect(t.frames.at(-1)?.candidates?.[0]).toMatchObject({ finishReason: "STOP", content: { parts: [{ functionCall: { id: "call_1" } }] } });
    expect(t.settle).toHaveBeenCalledTimes(1);
  });
});

it("deduplicates repeated Responses items and final snapshots while preserving distinct calls", async () => {
  const second = { ...item, call_id: "call_2", id: "fc_2" };
  const t = run("openai-responses", [done, done, { type: "response.completed", response: { output: [item, second], usage } }]);
  await t.execute();
  expect(t.tools().map(tool => tool.id)).toEqual(["call_1", "call_2"]);
});

it("never synthesizes a successful Anthropic stop at EOF after text", async () => {
  const t = run("anthropic", [streams.anthropic.text]);
  await expect(t.execute()).rejects.toMatchObject({ statusCode: 502 });
  expect(t.parts()).toEqual([{ text: "working" }]);
  expect(t.frames).toHaveLength(1);
});

it("accepts an explicit Anthropic message_stop without a reason only for ordinary text", async () => {
  const t = run("anthropic", [streams.anthropic.text, { type: "message_stop" }]);
  await t.execute();
  expect(t.frames.at(-1)?.candidates?.[0]?.finishReason).toBe("STOP");
});

describe("Google native streamed tool completion", () => {
  const signed = { functionCall: { id: "call_1", name: "save", args: { key: "item" } }, thoughtSignature: "original-signature" };
  const media = [{ inlineData: { mimeType: "image/png", data: "YQ==" } },
    { fileData: { mimeType: "image/jpeg", fileUri: "gs://fixture/photo.jpg" } }];
  const usageMetadata = { promptTokenCount: 7, candidatesTokenCount: 4, totalTokenCount: 11 };
  const first = { candidates: [{ index: 0, content: { role: "model", parts: [...media, signed] } }], usageMetadata };
  it("does not repeat a signed call without an ID when the last frame echoes it", async () => {
    const call = { functionCall: { name: "save", args: { key: "item" } } };
    const signedCall = { ...call, thoughtSignature: "original-signature" };
    const t = run("google-native", [
      { candidates: [{ index: 0, content: { role: "model", parts: [signedCall] } }] },
      { candidates: [{ index: 0, content: { role: "model", parts: [call] }, finishReason: "STOP" }] },
    ]);
    await t.execute();
    expect(t.parts()).toEqual([signedCall]);
  });
  it("blocks partial Google arguments even when a stop frame arrives", async () => {
    const part = { functionCall: { name: "save", willContinue: true, partialArgs: [{ stringValue: "unfinished" }] } };
    const t = run("google-native", [{ candidates: [{ index: 0, content: { role: "model", parts: [part] }, finishReason: "STOP" }], usageMetadata }]);
    await expect(t.execute()).rejects.toMatchObject({ statusCode: 502 });
    expect(t.tools()).toEqual([]);
    expect(t.settle).toHaveBeenCalledWith(502, usageMetadata);
  });
  it("rejects a truncated multiline tool event at EOF without releasing a tool", async () => {
    const frame = { candidates: [{ content: { parts: [{ functionCall: { name: "save", args: { key: "item" } } }] },
      finishReason: "STOP" }], usageMetadata: usage };
    const json = JSON.stringify(frame);
    const split = json.indexOf('"finishReason"');
    const wire = "data: " + json.slice(0, split) + "\ndata: " + json.slice(split, -1) + "\n";
    const t = run("google-native", [], true, wire);
    await expect(t.execute()).rejects.toMatchObject({ statusCode: 502, message: "Upstream sent malformed SSE JSON" });
    expect(t.frames).toEqual([]);
    expect(t.tools()).toEqual([]);
  });
  it("waits for the matching candidate, preserving image data and the original signature", async () => {
    const t = run("google-native", [first, { candidates: [{ index: 1, finishReason: "STOP" }] },
      { candidates: [{ index: 0, finishReason: "STOP" }] }]);
    await expect(t.execute()).resolves.toMatchObject({ usage: usageMetadata });
    expect(t.frames[0]?.candidates?.[0]?.content?.parts).toEqual(media);
    expect(t.frames.at(-1)?.candidates?.[0]).toMatchObject({ index: 0, finishReason: "STOP", content: { parts: [signed] } });
    expect(t.tools()).toHaveLength(1);
  });
  it.each(["eof", "MAX_TOKENS", "MALFORMED_FUNCTION_CALL", "SAFETY"])("blocks a pending tool on %s", async finishReason => {
    const t = run("google-native", [first, { candidates: [{ index: finishReason === "eof" ? 1 : 0,
      finishReason: finishReason === "eof" ? "STOP" : finishReason }] }]);
    await expect(t.execute()).rejects.toMatchObject({ statusCode: 502 });
    expect(t.parts()).toEqual(media);
    expect(t.settle).toHaveBeenCalledWith(502, usageMetadata);
    expect(t.fetch).toHaveBeenCalledTimes(1);
  });
});
