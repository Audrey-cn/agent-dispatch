import { describe, expect, it, vi } from "vitest";
import { dispatchFetch } from "../src/adapters/transport.js";
import { executeAdapter } from "../src/adapters/index.js";
import { anthropicToGenAI, openaiResponsesToGenAI, openaiToGenAI } from "../src/adapters/inbound.js";
import { wireImageCount } from "../src/media.js";
import { genaiBody } from "../src/routes/http.js";
import { DEFAULT_SANITIZER_FLAGS, type GenAIRequestBody, type GenAIStreamFrame, type UpstreamProfile } from "../src/types.js";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
const jpg = "/9j/4AAQSkZJRgABAQ==";
const url = "https://media.example.com/captures/shot.PNG?format=jpeg";
const opaqueUrl = "https://media.example.com/captures/123?path=.jpg";
const mislabeled = { inlineData: { mimeType: "image/jpeg", data: png } };
const preferredMime = { inlineData: { mimeType: "image/png", data: png } };
type Protocol = UpstreamProfile["protocol"];

// Direct mode can use a transport other than global fetch. Stub at its boundary.
vi.mock("../src/adapters/transport.js", () => ({ dispatchFetch: vi.fn() }));

function run(protocol: Protocol, body: GenAIRequestBody, requireCompleteText = false, downgradeImagesToText = false) {
  return executeAdapter({
    model: "fixture", body, options: { requireCompleteText }, audits: [], isStream: false,
    upstream: { id: "fake", name: "Fake", protocol, apiKey: "fixture", baseUrl: "http://127.0.0.1:1",
      networkMode: "direct", enabled: true, sanitizer: { ...DEFAULT_SANITIZER_FLAGS, downgradeImagesToText } },
    signal: new AbortController().signal, onFirstChunk() {}, async writeSse() {},
  });
}

function mockWire(result: unknown = { candidates: [] }) {
  const fetch = vi.mocked(dispatchFetch).mockReset().mockImplementation(async () => Response.json(result));
  return { fetch, sent: () => JSON.parse(String(fetch.mock.calls[0]?.[1].body)) };
}

function inboundToolImage(imageUrl: string) {
  return openaiResponsesToGenAI({ model: "fixture", input: [
    { type: "function_call", call_id: "call_image", name: "capture", arguments: "{}" },
    { type: "function_call_output", call_id: "call_image", output: [{ type: "input_image", image_url: imageUrl }] },
  ] }).body;
}

describe("Dispatch vision wire compatibility", () => {
  it("splits Google text and media and cleans references when replacing named image attachments", async () => {
    const { sent, fetch } = mockWire();
    const body = { contents: [{ role: "user", parts: [
      { text: "caption", ...preferredMime },
      { functionResponse: { name: "inspect", response: { image: { $ref: "a" }, foreign: { $ref: "b" } },
        parts: [{ inlineData: { ...preferredMime.inlineData, displayName: "a" } }] } },
    ] }] };
    await run("google-native", body);
    expect(sent().contents[0].parts.slice(0, 2)).toEqual([{ text: "caption" }, preferredMime]);
    fetch.mockClear();
    await run("google-native", body, false, true);
    const tool = sent().contents[0].parts[1].functionResponse;
    expect(tool.parts).toBeUndefined();
    expect(tool.response).toMatchObject({ image: expect.stringContaining("Image omitted"), foreign: { $ref: "b" } });
    expect(JSON.stringify(sent())).not.toContain(png);
  });

  it.each(["openai", "anthropic"] as const)("replays prior assistant images on %s after the paired tool result", async protocol => {
    const { sent } = mockWire({ choices: [{ message: { content: "ok" } }], content: [{ type: "text", text: "ok" }] });
    await run(protocol, { contents: [
      { role: "user", parts: [{ text: "draw" }] },
      { role: "model", parts: [{ text: "drawn", ...preferredMime }, { functionCall: { id: "call_a", name: "inspect" } }] },
      { role: "user", parts: [{ functionResponse: { id: "call_a", name: "inspect", response: { ok: true } } }, { text: "review" }] },
    ] });
    const { messages } = sent();
    expect(wireImageCount(protocol, sent())).toBe(1);
    expect(JSON.stringify(messages[1])).toContain("drawn");
    expect(JSON.stringify(messages[1])).not.toContain(png);
    expect(JSON.stringify(messages.at(-1))).toContain("earlier assistant message");
    expect(JSON.stringify(messages.at(-1))).toContain(png);
    if (protocol === "openai") expect(messages[2]).toMatchObject({ role: "tool", tool_call_id: "call_a" });
    else expect(messages[2].content[0]).toMatchObject({ type: "tool_result", tool_use_id: "call_a" });
  });

  it("infers MIME from a URL path across image URL inputs and passes the original URL", async () => {
    const mock = mockWire();
    const anthropic = anthropicToGenAI({ model: "fixture", messages: [
      { role: "user", content: [{ type: "image", source: { type: "url", url } }] },
    ] }).body;
    const openai = openaiToGenAI({ model: "fixture", messages: [
      { role: "user", content: [{ type: "image_url", image_url: { url } }] },
    ] }).body;
    expect(anthropic.contents).toEqual(openai.contents);
    expect(anthropic.contents?.[0]?.parts[0]).toEqual({ fileData: { mimeType: "image/png", fileUri: url } });
    await run("google-native", inboundToolImage(url));
    expect(mock.sent().contents[1].parts[0].functionResponse.parts).toEqual([{ fileData: { mimeType: "image/png", fileUri: url } }]);
    expect(mock.fetch).toHaveBeenCalledTimes(1);
  });

  it("requires a concrete MIME for native Google while keeping extensionless URLs on URL-capable adapters", async () => {
    const { fetch } = mockWire({ status: "completed", output: [] });
    const body = inboundToolImage(opaqueUrl);
    await expect(run("google-native", body)).rejects.toThrow(/explicit MIME type/);
    expect(fetch).not.toHaveBeenCalled();
    await run("openai-responses", body);
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1].body)).input[1].output).toEqual([
      { type: "input_image", image_url: opaqueUrl, detail: "auto" },
    ]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("whitelists Gemini tool media fields, retains names and scoped text, and protects document types", async () => {
    const { sent } = mockWire();
    const body = genaiBody({ contents: [{ role: "user", parts: [{ functionResponse: {
      name: "capture", id: "tool-A", response: { attachmentText: "Reserved", nested: { thought: true } }, parts: [
        { text: "label", thought: true, extra: "drop", inline_data: { mime_type: "image/jpeg", data: png, display_name: "shot", unknown: true } },
        { file_data: { mime_type: "image/png", file_uri: url, display_name: "reference", unknown: true }, thought_signature: "drop" },
        { inlineData: { mimeType: "application/pdf", data: png, unknown: true } },
        { text: "tail", unknown: true },
      ],
    } }] }] });
    const original = structuredClone(body);
    await run("google-native", body);
    expect(sent().contents[0].parts[0].functionResponse).toEqual({
      name: "capture", id: "tool-A", response: { attachmentText: "Reserved", nested: { thought: true }, attachmentText2: "label\ntail" },
      parts: [
        { inlineData: { ...preferredMime.inlineData, displayName: "shot" } },
        { fileData: { mimeType: "image/png", fileUri: url, displayName: "reference" } },
        { inlineData: { mimeType: "application/pdf", data: png } },
      ],
    });
    expect(body).toEqual(original);
  });

  it("replays model history and the current user image as two separate, valid Responses input entries", async () => {
    const { sent } = mockWire({ status: "completed", output: [] });
    const body = openaiResponsesToGenAI({ model: "fixture", input: [
      { role: "user", content: "draw" },
      { role: "assistant", content: [{ type: "output_text", text: "Here is the image" }] },
      { type: "image_generation_call", status: "completed", result: png, output_format: "jpeg" },
      { role: "user", content: [{ type: "input_text", text: "compare" }, { type: "input_image", image_url: `data:image/png;base64,${jpg}` }] },
    ] }).body;
    await run("openai-responses", body);
    expect(wireImageCount("openai-responses", sent())).toBe(2);
    expect(sent().input).toEqual([
      { type: "message", role: "user", content: [{ type: "input_text", text: "draw" }] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "Here is the image" }] },
      { type: "message", role: "user", content: [
        { type: "input_text", text: expect.stringContaining("earlier assistant message") },
        { type: "input_image", image_url: `data:image/png;base64,${png}`, detail: "auto" },
      ] },
      { type: "message", role: "user", content: [
        { type: "input_text", text: "compare" }, { type: "input_image", image_url: `data:image/jpeg;base64,${jpg}`, detail: "auto" },
      ] },
    ]);
  });

  it("keeps parallel Responses tool results ahead of media replay and paired by their original IDs", async () => {
    const { sent } = mockWire({ status: "completed", output: [] });
    await run("openai-responses", { contents: [
      { role: "model", parts: [{ functionCall: { id: "call_a", name: "capture" } },
        mislabeled, { functionCall: { id: "call_b", name: "capture" } }] },
      { role: "user", parts: [{ functionResponse: { id: "call_b", name: "capture", response: "B", parts: [mislabeled] } }, { text: "next" }] },
      { role: "user", parts: [{ functionResponse: { id: "call_a", name: "capture", response: "A" } }] },
    ] });
    expect(wireImageCount("openai-responses", sent())).toBe(2);
    expect(sent().input).toMatchObject([
      { type: "function_call", call_id: "call_a" }, { type: "function_call", call_id: "call_b" },
      { type: "function_call_output", call_id: "call_b", output: [
        { type: "input_text", text: "B" }, { type: "input_image", image_url: `data:image/png;base64,${png}` },
      ] },
      { type: "function_call_output", call_id: "call_a", output: "A" },
      { type: "message", role: "user", content: [{ type: "input_text", text: expect.stringContaining("earlier assistant message") }, { type: "input_image" }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "next" }] },
    ]);
  });

  it("keeps generated Responses images in normalized model output", async () => {
    mockWire({ status: "completed", output: [{ type: "image_generation_call", status: "completed", result: png }] });
    const result = await run("openai-responses", {});
    expect((result.response as GenAIStreamFrame).candidates?.[0]?.content?.parts).toEqual([preferredMime]);
  });

  it.each([
    { protocol: "openai" as const, finish: "length", expected: "MAX_TOKENS" },
    { protocol: "openai" as const, finish: "stop", refusal: true, expected: "SAFETY" },
    { protocol: "openai" as const, finish: undefined, expected: "OTHER" },
    { protocol: "openai" as const, finish: "stop", expected: "STOP" },
    { protocol: "anthropic" as const, finish: "max_tokens", expected: "MAX_TOKENS" },
    { protocol: "anthropic" as const, finish: "refusal", expected: "SAFETY" },
    { protocol: "anthropic" as const, finish: undefined, expected: "OTHER" },
    { protocol: "anthropic" as const, finish: "end_turn", expected: "STOP" },
    { protocol: "openai-responses" as const, finish: "incomplete", reason: "max_output_tokens", expected: "MAX_TOKENS" },
    { protocol: "openai-responses" as const, finish: "incomplete", reason: "content_filter", expected: "SAFETY" },
    { protocol: "openai-responses" as const, finish: "completed", refusal: true, expected: "SAFETY" },
    { protocol: "openai-responses" as const, finish: "incomplete", expected: "OTHER" },
    { protocol: "openai-responses" as const, finish: undefined, expected: "OTHER" },
    { protocol: "openai-responses" as const, finish: "in_progress", expected: "OTHER" },
    { protocol: "openai-responses" as const, finish: "completed", expected: "STOP" },
  ])("normalizes $protocol termination $finish to $expected for vision descriptions", async ({ protocol, finish, reason, refusal, expected }) => {
    const text = "Some generated text";
    const result = protocol === "openai" ? {
      choices: [{ finish_reason: finish, message: { content: text, refusal: refusal ? "Refused" : null } }],
      usage: { prompt_tokens: 4, completion_tokens: 5 },
    } : protocol === "anthropic" ? {
      stop_reason: finish, content: [{ type: "text", text }], usage: { input_tokens: 4, output_tokens: 5 },
    } : {
      status: finish, incomplete_details: reason ? { reason } : null,
      output: [{ type: "message", content: [{ type: "output_text", text }, ...(refusal ? [{ type: "refusal" }] : [])] }],
      usage: { input_tokens: 4, output_tokens: 5 },
    };
    mockWire(result);
    const response = await run(protocol, {}, true);
    expect((response.response as GenAIStreamFrame).candidates?.[0]?.finishReason).toBe(expected);
    expect(response.usage).toMatchObject({ promptTokenCount: 4, candidatesTokenCount: 5 });
  });
});
