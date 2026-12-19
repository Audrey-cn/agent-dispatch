import { describe, expect, it } from "vitest";
import { buildOpenAIRequest } from "../src/adapters/openai.js";
import { buildOpenAIResponsesRequest } from "../src/adapters/openai-responses.js";
import { buildAnthropicRequest } from "../src/adapters/anthropic.js";
import { DEFAULT_SANITIZER_FLAGS, sanitizeSchema, type GenAIRequestBody, type SanitizerAuditEvent, type UpstreamProfile } from "../src/index.js";

const openaiUpstream: UpstreamProfile = {
  id: "relay",
  name: "Relay",
  protocol: "openai",
  baseUrl: "https://fixture.invalid/v1",
  apiKey: "test",
  enabled: true,
  sanitizer: { ...DEFAULT_SANITIZER_FLAGS },
};

const responsesUpstream: UpstreamProfile = {
  ...openaiUpstream,
  protocol: "openai-responses",
};

const anthropicUpstream: UpstreamProfile = {
  ...openaiUpstream,
  protocol: "anthropic",
};

describe("tool and response schema forwarding", () => {
  it("strips Gemini-only tool declaration fields and normalizes parametersJsonSchema / non-object schemas in OpenAI requests", () => {
    const audits: SanitizerAuditEvent[] = [];
    const body = {
      contents: [{ role: "user", parts: [{ text: "run tools" }] }],
      tools: [
        {
          functionDeclarations: [
            {
              name: "json_schema_tool",
              description: "Uses parametersJsonSchema",
              parametersJsonSchema: {
                type: "OBJECT",
                properties: { query: { type: "STRING" }, broken: null },
                additionalProperties: null,
              },
              response: { type: "OBJECT" },
              behavior: "NON_BLOCKING",
            },
            {
              name: "invalid_schema_tool",
              parameters: "not-an-object",
            },
            {
              name: "null_schema_tool",
              parameters: null,
            },
          ],
        },
      ],
    } as unknown as GenAIRequestBody;

    const req = buildOpenAIRequest("gemini-4-neon", body, false, openaiUpstream, {}, audits);
    const tools = req.tools as Array<{ type: string; function: Record<string, unknown> }>;
    expect(tools).toHaveLength(3);

    expect(Object.keys(tools[0]!.function).sort()).toEqual(["description", "name", "parameters"]);
    expect(tools[0]!.function.parameters).toEqual({
      type: "object",
      properties: { query: { type: "string" } },
    });

    expect(tools[1]!.function).toEqual({
      name: "invalid_schema_tool",
      parameters: { type: "object", properties: {} },
    });
    expect(tools[2]!.function).toEqual({
      name: "null_schema_tool",
      parameters: { type: "object", properties: {} },
    });
  });

  it("handles parametersJsonSchema in OpenAI Responses and Anthropic adapters and guards non-object responseSchema", () => {
    const audits: SanitizerAuditEvent[] = [];
    const body = {
      contents: [{ role: "user", parts: [{ text: "hello" }] }],
      tools: [
        {
          functionDeclarations: [
            {
              name: "lookup",
              description: "Lookup item",
              parametersJsonSchema: { type: "OBJECT", properties: { id: { type: "STRING" } } },
            },
          ],
        },
      ],
      generationConfig: {
        responseMimeType: "application/json",
        responseSchema: "invalid-top-level",
      },
    } as unknown as GenAIRequestBody;

    const openaiReq = buildOpenAIRequest("gemini-4-neon", body, false, openaiUpstream, {}, audits);
    expect(openaiReq.response_format).toEqual({ type: "json_object" });

    const respReq = buildOpenAIResponsesRequest("gpt-6.2-sol", body, false, responsesUpstream, {}, audits);
    expect((respReq.tools as Array<Record<string, unknown>>)[0]?.parameters).toEqual({
      type: "object",
      properties: { id: { type: "string" } },
    });
    expect(respReq.text).toEqual({ format: { type: "json_object" } });

    const anthReq = buildAnthropicRequest("claude-sonnet-4-6", body, false, anthropicUpstream, {}, audits);
    expect((anthReq.tools as Array<Record<string, unknown>>)[0]?.input_schema).toEqual({
      type: "object",
      properties: { id: { type: "string" } },
    });
  });

  it("strips null items and null additionalProperties while keeping valid array items", () => {
    const audits: SanitizerAuditEvent[] = [];
    const cleaned = sanitizeSchema(
      {
        type: "OBJECT",
        additionalProperties: "invalid",
        properties: {
          tags: { type: "ARRAY", items: null },
          nullableName: { type: ["string", "null"], enum: [] },
          unspecified: { type: "TYPE_UNSPECIFIED" },
          union: { anyOf: [{ type: "STRING" }, null, "bad"] },
          emptyUnion: { oneOf: [null] },
          validBool: true,
          badProp: 123,
        },
        required: ["tags", "tags", 42, "missing"],
      },
      audits,
    );
    expect(cleaned).toEqual({
      type: "object",
      properties: {
        tags: { type: "array", items: { type: "string" } },
        nullableName: { type: "string" },
        unspecified: {},
        union: { anyOf: [{ type: "string" }] },
        emptyUnion: {},
        validBool: true,
      },
      required: ["tags"],
    });
  });
});
