import { describe, expect, it } from "vitest";
import { toRedactedErrorEntry } from "../src/inspector/error-log.js";
import { summarizeGenAIRequest } from "../src/inspector/ring-buffer.js";
import type { InspectorRecord } from "../src/types.js";

describe("request scale telemetry", () => {
  it("estimates input tokens for text, tools, and CJK while ignoring base64 image blobs", () => {
    const hugeBase64 = "A".repeat(200_000);
    const summary = summarizeGenAIRequest({
      systemInstruction: { parts: [{ text: "You are a helpful coding assistant." }] },
      contents: [
        {
          role: "user",
          parts: [
            { text: "请帮我分析一下这个日志为什么在长对话里返回 403 错误。" },
            { inlineData: { mimeType: "image/png", data: hugeBase64 } },
          ],
        },
        {
          role: "model",
          parts: [{ functionCall: { name: "read_file", args: { path: "/tmp/example.log" } } }],
        },
      ],
      tools: [
        {
          functionDeclarations: [
            {
              name: "read_file",
              description: "Read a text file",
              parameters: { type: "object", properties: { path: { type: "string" } } },
            },
          ],
        },
      ],
    });

    expect(summary.imageCount).toBe(1);
    expect(summary.turnCount).toBe(2);
    expect(summary.toolCount).toBe(1);
    // Base64 payload must NOT inflate text token estimation into tens of thousands.
    expect(summary.estimatedInputTokens).toBeGreaterThan(50);
    expect(summary.estimatedInputTokens).toBeLessThan(1_000);
  });

  it("carries turnCount and estimatedInputTokens into redacted error log entries", () => {
    const record: InspectorRecord = {
      id: "req-403",
      timestamp: "2026-12-19T06:00:00.000Z",
      slotId: "gemini-4-neon-2",
      upstreamId: "relay-1",
      upstreamName: "Relay",
      protocol: "openai",
      targetModel: "gemini-4-neon",
      isStream: true,
      statusCode: 403,
      totalMs: 4200,
      hasImages: false,
      imageCount: 0,
      toolCount: 130,
      sanitizations: [],
      failoverAttempts: [],
      errorMessage: "Upstream returned HTTP 403: ",
      inboundSummary: {
        imageCount: 0,
        mimes: [],
        turnCount: 84,
        toolCount: 130,
        estimatedInputTokens: 108_500,
      },
    };

    const redacted = toRedactedErrorEntry(record);
    expect(redacted.turnCount).toBe(84);
    expect(redacted.estimatedInputTokens).toBe(108_500);
  });
});
