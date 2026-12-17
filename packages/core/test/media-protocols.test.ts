import { describe, expect, it, vi } from "vitest";
import { buildAnthropicRequest } from "../src/adapters/anthropic.js";
import { executeGoogleNative } from "../src/adapters/google-native.js";
import { anthropicToGenAI, openaiResponsesToGenAI } from "../src/adapters/inbound.js";
import { buildOpenAIResponsesRequest } from "../src/adapters/openai-responses.js";
import { buildOpenAIRequest } from "../src/adapters/openai.js";
import { genaiBody } from "../src/routes/http.js";
import { DEFAULT_SANITIZER_FLAGS, type GenAIRequestBody, type SanitizerAuditEvent, type UpstreamProfile } from "../src/types.js";

const href = "https://media.example.com/report.jpg";
const png = "iVBORw0KGgo=";
const upstream: UpstreamProfile = {
  id: "fixture", name: "Fixture", baseUrl: "https://api.example.com", protocol: "openai",
  enabled: true, apiKey: "", sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
};

describe("tool media protocol translation", () => {
  it("retains Responses tool media and accompanying text as an ordered output array", () => {
    const output = [
      { type: "input_text", text: "Before" },
      { type: "input_image", image_url: "data:image/png;base64," + png, detail: "auto" },
      { type: "input_image", image_url: href, detail: "auto" },
      { type: "input_text", text: "After" },
    ];
    const { body } = openaiResponsesToGenAI({
      model: "fixture",
      input: [
        { type: "function_call", call_id: "call_capture", name: "capture", arguments: "{}" },
        { type: "function_call_output", call_id: "call_capture", output },
      ],
    });
    expect(body.contents?.[1]?.parts[0]?.functionResponse?.parts).toEqual([
      { text: "Before" }, { inlineData: { mimeType: "image/png", data: png } },
      { fileData: { fileUri: href, mimeType: "image/jpeg" } }, { text: "After" },
    ]);
    expect(buildOpenAIResponsesRequest("fixture", body, false, upstream, {}, []).input).toMatchObject([
      { type: "function_call" }, { type: "function_call_output", output },
    ]);
  });

  it("collects real parallel Chat tool results before replaying their images", () => {
    const body: GenAIRequestBody = { contents: [
      { role: "model", parts: [
        { functionCall: { name: "capture", id: "call_a" } },
        { functionCall: { name: "capture", id: "call_b" } },
      ] },
      { role: "user", parts: [{ functionResponse: {
        name: "capture", id: "call_a", response: "A", parts: [
          { text: "Capture notes" }, { inlineData: { mimeType: "image/png", data: png } },
          { fileData: { mimeType: "image/jpeg", fileUri: href } },
        ],
      } }] },
      { role: "user", parts: [{ functionResponse: { name: "capture", id: "call_b", response: "B" } }] },
    ] };
    expect(buildOpenAIRequest("fixture", body, false, upstream, {}, []).messages).toMatchObject([
      { role: "assistant" },
      { role: "tool", tool_call_id: "call_a", content: "A\nCapture notes" },
      { role: "tool", tool_call_id: "call_b" },
      { role: "user", content: [
        { type: "image_url", image_url: { url: "data:image/png;base64," + png } },
        { type: "image_url", image_url: { url: href } },
      ] },
    ]);
  });

  it("replays Anthropic tool URL images, documents and error status without inventing empty text blocks", () => {
    const content = [
      { type: "image", source: { type: "url", url: href } },
      { type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBERg==" } },
    ];
    const { body } = anthropicToGenAI({ model: "fixture", messages: [
      { role: "assistant", content: [{ type: "tool_use", id: "call_a", name: "capture", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_a", is_error: true, content }] },
    ] });
    expect(buildAnthropicRequest("fixture", body, false, upstream, {}, []).messages).toMatchObject([
      { role: "assistant" },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_a", is_error: true, content }] },
    ]);
  });

  it("normalizes GenAI protocol fields while retaining arbitrary tool values", () => {
    const response = { inline_data: { file_uri: "ordinary JSON" } };
    const args = { thought_signature: "ordinary JSON" };
    const body = genaiBody({ contents: [
      { role: "model", parts: [{ function_call: { name: "capture", args } }] },
      { role: "user", parts: [{ function_response: {
        name: "capture", response, parts: [
          { inline_data: { mime_type: "image/png", data: png } },
          { file_data: { mime_type: "image/jpeg", file_uri: href } },
        ],
      } }] },
    ] });
    expect(body.contents).toEqual([
      { role: "model", parts: [{ functionCall: { name: "capture", args } }] },
      { role: "user", parts: [{ functionResponse: {
        name: "capture", response, parts: [
          { inlineData: { mimeType: "image/png", data: png } },
          { fileData: { mimeType: "image/jpeg", fileUri: href } },
        ],
      } }] },
    ]);
  });

  it("rejects Responses file IDs and unsupported tool attachment types explicitly", () => {
    for (const output of [
      [{ type: "input_image", file_id: "file-fixture" }],
      [{ type: "input_file", file_id: "file-fixture" }],
      [{ type: "input_audio", data: "fixture" }],
    ]) {
      expect(() => openaiResponsesToGenAI({
        model: "fixture", input: [{ type: "function_call_output", call_id: "call_a", output }],
      })).toThrow(expect.objectContaining({ statusCode: 400, message: expect.stringMatching(/file_id|attachment/i) }));
    }
  });

  it("keeps JSON strings opaque and rejects unsafe attachment URLs and ambiguous GenAI file types", () => {
    const output = JSON.stringify([{ type: "input_image", image_url: href }]);
    const { body } = openaiResponsesToGenAI({
      model: "fixture", input: [{ type: "function_call_output", call_id: "call_a", output }],
    });
    expect(body.contents?.[0]?.parts[0]?.functionResponse).toMatchObject({ response: output });
    expect(body.contents?.[0]?.parts[0]?.functionResponse).not.toHaveProperty("parts");
    expect(() => openaiResponsesToGenAI({
      model: "fixture", input: [{ type: "function_call_output", call_id: "call_a", output: [
        { type: "input_image", image_url: "http://127.0.0.1/secret.png" },
      ] }],
    })).toThrow(expect.objectContaining({ statusCode: 400, message: expect.stringMatching(/public HTTP/) }));
    expect(() => genaiBody({ contents: [{ role: "user", parts: [{ fileData: { fileUri: href } }] }] }))
      .toThrow(expect.objectContaining({ statusCode: 400, message: expect.stringMatching(/mimeType/) }));
  });

  it.each([false, true])("applies Google image downgrade to all media positions (countTokens=%s)", async countTokens => {
    const data = { inlineData: { mimeType: "image/png", data: png } };
    const url = { fileData: { mimeType: "image/jpeg", fileUri: href } };
    const pdf = { fileData: { mimeType: "application/pdf", fileUri: "https://media.example.com/report.pdf" } };
    const body: GenAIRequestBody = { contents: [{ role: "user", parts: [
      data, url, { functionResponse: { name: "capture", response: { ok: true }, parts: [{ text: "Report" }, data, url, pdf] } },
    ] }] };
    const original = structuredClone(body);
    const sent: GenAIRequestBody[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: URL, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return Response.json({});
    }));
    const audits: SanitizerAuditEvent[] = [];
    try {
      await executeGoogleNative({
        model: "fixture", body, upstream: {
          ...upstream, protocol: "google-native", sanitizer: { ...upstream.sanitizer, downgradeImagesToText: true },
        },
        audits, countTokens, options: {}, isStream: false, signal: new AbortController().signal,
        onFirstChunk() {}, async writeSse() {},
      });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(sent[0]?.contents?.[0]?.parts).toEqual([
      { text: "[Image omitted: image/png]" }, { text: "[Image omitted: image/jpeg]" },
      { functionResponse: {
        name: "capture", response: { ok: true, attachmentText: "Report\n[Image omitted: image/png]\n[Image omitted: image/jpeg]" }, parts: [pdf],
      } },
    ]);
    expect(audits.filter(audit => audit.rule === "image_downgraded")).toHaveLength(4);
    expect(body).toEqual(original);
  });
});
