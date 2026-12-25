import { describe, expect, it } from "vitest";
import { events as sseEvents } from "../src/adapters/shared.js";
import type { ModelSlot, SanitizerAuditEvent } from "../src/types.js";
import {
  InlineThinkSplitter,
  ResilientSseParser,
  ToolCallIdTracker,
  enforceContextWindowInvariant,
  expandSlotToAntigravityModels,
  mapEffortToAnthropicBudget,
  mapEffortToOpenAI,
  parseModelEffort,
  resolveThinkingEffort,
  salvageToolArguments,
  sanitizeSchema,
} from "../src/sanitizer/index.js";

// ---------------------------------------------------------------------------
// schema
// ---------------------------------------------------------------------------

describe("sanitizeSchema", () => {
  it("fixes the real sv9-mac update_steps schema bug", () => {
    const audits: SanitizerAuditEvent[] = [];
    const schema = {
      type: "OBJECT",
      properties: {
        steps: { type: "ARRAY", maxItems: "12", nullable: true },
      },
      required: ["steps"],
    };

    const out = sanitizeSchema(schema, audits) as any;

    expect(out.type).toBe("object");
    expect(out.properties.steps.type).toBe("array");
    expect(out.properties.steps.maxItems).toBe(12);
    expect(out.properties.steps.items).toEqual({ type: "string" });
    expect("nullable" in out.properties.steps).toBe(false);
    expect(audits.find((a) => a.rule === "schema_int64_coerced")?.count).toBe(1);
    expect(audits.some((a) => a.rule === "schema_cleanup")).toBe(true);
  });

  it("recursively coerces every int64 schema key", () => {
    const audits: SanitizerAuditEvent[] = [];
    const schema = {
      type: "object",
      minProperties: "1",
      maxProperties: "9",
      properties: {
        a: { type: "STRING", minLength: "2", maxLength: "50" },
        b: { type: "array", items: { type: "integer" }, minItems: "0", maxItems: "100" },
      },
    };

    const out = sanitizeSchema(schema, audits) as any;

    expect(out.properties.a.minLength).toBe(2);
    expect(out.properties.a.maxLength).toBe(50);
    expect(out.properties.b.minItems).toBe(0);
    expect(out.properties.b.maxItems).toBe(100);
    expect(out.minProperties).toBe(1);
    expect(out.maxProperties).toBe(9);
    expect(out.properties.a.type).toBe("string");
    expect(audits.find((a) => a.rule === "schema_int64_coerced")?.count).toBe(6);
  });

  it("strips Gemini-only keys and does not mutate the source", () => {
    const audits: SanitizerAuditEvent[] = [];
    const schema = {
      type: "object",
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $id: "x",
      propertyOrdering: ["a"],
      properties: { a: { type: "string", default: "hi", examples: ["hi"] } },
    };

    const out = sanitizeSchema(schema, audits) as any;

    expect(out.$schema).toBeUndefined();
    expect(out.$id).toBeUndefined();
    expect(out.propertyOrdering).toBeUndefined();
    expect(out.properties.a.default).toBeUndefined();
    expect(out.properties.a.examples).toBeUndefined();
    expect(schema.$schema).toBeDefined();
    expect(schema.properties.a.default).toBe("hi");
  });

  it("adds properties for objects and items for arrays", () => {
    const audits: SanitizerAuditEvent[] = [];
    const out = sanitizeSchema(
      { type: "object", properties: { x: { type: "array" } }, additionalProperties: false },
      audits,
    ) as any;

    expect(out.properties.x.items).toEqual({ type: "string" });
    const bare = sanitizeSchema({ type: "object" }, audits) as any;
    expect(bare.properties).toEqual({});
  });

  it("drops dangling required entries but keeps valid ones", () => {
    const audits: SanitizerAuditEvent[] = [];
    const out = sanitizeSchema(
      { type: "object", properties: { a: { type: "string" } }, required: ["a", "ghost", 42] },
      audits,
    ) as any;

    expect(out.required).toEqual(["a"]);
    expect(audits.find((a) => a.rule === "schema_cleanup")?.detail).toContain("dangling");
  });

  it("returns non-object schemas untouched", () => {
    const audits: SanitizerAuditEvent[] = [];
    expect(sanitizeSchema(true, audits)).toBe(true);
    expect(audits).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// effort
// ---------------------------------------------------------------------------

describe("parseModelEffort", () => {
  it("splits the @effort- prefix and legacy suffix case-insensitively", () => {
    expect(parseModelEffort("deepseek-flash@effort-max")).toEqual({ slotId: "deepseek-flash", effort: "max" });
    expect(parseModelEffort("mimo@EFFORT-HIGH")).toEqual({ slotId: "mimo", effort: "high" });
    expect(parseModelEffort("deepseek-flash@max")).toEqual({ slotId: "deepseek-flash", effort: "max" });
    expect(parseModelEffort("mimo@HIGH")).toEqual({ slotId: "mimo", effort: "high" });
    expect(parseModelEffort("gpt@xhigh")).toEqual({ slotId: "gpt", effort: "xhigh" });
  });

  it("leaves unsuffixed or non-effort suffixes alone", () => {
    expect(parseModelEffort("deepseek-flash")).toEqual({ slotId: "deepseek-flash" });
    expect(parseModelEffort("weird@turbo")).toEqual({ slotId: "weird@turbo" });
    expect(parseModelEffort("weird@lowly")).toEqual({ slotId: "weird@lowly" });
  });
});

describe("resolveThinkingEffort", () => {
  it("prefers the parsed suffix and keeps an explicit thinking budget", () => {
    const result = resolveThinkingEffort("max", {
      generationConfig: { thinkingConfig: { thinkingLevel: "low", thinkingBudget: 4096 } },
    });
    expect(result).toEqual({ effort: "max", budgetTokens: 4096 });
  });

  it("falls back to generationConfig.thinkingLevel", () => {
    const result = resolveThinkingEffort(undefined, {
      generationConfig: { thinkingConfig: { thinkingLevel: "MEDIUM" } },
    });
    expect(result).toEqual({ effort: "medium", budgetTokens: undefined });
  });

  it("returns nothing when neither source is set", () => {
    expect(resolveThinkingEffort(undefined, {})).toEqual({ effort: undefined, budgetTokens: undefined });
  });
});

describe("effort mapping", () => {
  it("maps to OpenAI reasoning_effort", () => {
    expect(mapEffortToOpenAI("low")).toBe("low");
    expect(mapEffortToOpenAI("medium")).toBe("medium");
    expect(mapEffortToOpenAI("high")).toBe("high");
    expect(mapEffortToOpenAI("xhigh")).toBe("high");
    expect(mapEffortToOpenAI("max")).toBe("high");
  });

  it("maps to Anthropic thinking budgets", () => {
    expect(mapEffortToAnthropicBudget("low")).toBe(2048);
    expect(mapEffortToAnthropicBudget("medium")).toBe(8192);
    expect(mapEffortToAnthropicBudget("high")).toBe(16384);
    expect(mapEffortToAnthropicBudget("xhigh")).toBe(24576);
    expect(mapEffortToAnthropicBudget("max")).toBe(32768);
    expect(mapEffortToAnthropicBudget("max", 1000)).toBe(1000);
  });
});

describe("enforceContextWindowInvariant", () => {
  it("raises maxTokens to 2 * maxOutputTokens, or leaves it alone", () => {
    expect(enforceContextWindowInvariant(1000, 1000)).toEqual({
      maxTokens: 2000,
      maxOutputTokens: 1000,
      adjusted: true,
    });
    expect(enforceContextWindowInvariant(100000, 1000)).toEqual({
      maxTokens: 100000,
      maxOutputTokens: 1000,
      adjusted: false,
    });
  });
});

describe("expandSlotToAntigravityModels", () => {
  const slot: ModelSlot = {
    slotId: "deepseek-flash",
    displayName: "DeepSeek Flash",
    maxTokens: 1500,
    maxOutputTokens: 1000,
    supportsImages: true,
    supportsThinking: true,
    targets: [{ upstreamId: "deepseek", model: "deepseek-flash" }],
    effortVariants: [
      { effort: "low" },
      { effort: "high", label: "Fast High", thinkingBudget: 9000 },
      { effort: "max" },
    ],
  };

  it("emits the base model entry when no effortVariants are configured, with window invariant enforced", () => {
    const [base] = expandSlotToAntigravityModels({ ...slot, effortVariants: undefined });
    expect(base).toMatchObject({
      modelId: "deepseek-flash",
      displayName: "DeepSeek Flash",
      maxTokens: 2000,
      maxOutputTokens: 1000,
      supportsImages: true,
      supportsThinking: true,
    });
  });

  it("expands effort variants without duplicating the bare base entry in Antigravity picker", () => {
    const entries = expandSlotToAntigravityModels(slot);
    expect(entries).toHaveLength(3);
    expect(entries.map((e) => e["modelId"])).toEqual([
      "deepseek-flash@effort-low",
      "deepseek-flash@effort-high",
      "deepseek-flash@effort-max",
    ]);
    expect(entries[0]).toMatchObject({
      displayName: "DeepSeek Flash (Low)",
      supportsThinking: true,
      thinkingLevel: "low",
      maxTokens: 2000,
    });
    expect(entries[1]).toMatchObject({
      displayName: "DeepSeek Flash (Fast High)",
      thinkingLevel: "high",
      thinkingBudget: 9000,
    });
    expect(entries[2]).toMatchObject({ thinkingLevel: "xhigh" });
  });
});

// ---------------------------------------------------------------------------
// think-stream
// ---------------------------------------------------------------------------

describe("InlineThinkSplitter", () => {
  it("splits tags across arbitrary chunk boundaries", () => {
    const splitter = new InlineThinkSplitter();
    const segments = [
      ...splitter.push("<thi"),
      ...splitter.push("nk>reason</th"),
      ...splitter.push("ink>answer"),
      ...splitter.flush(),
    ];

    expect(segments).toEqual([
      { text: "reason", thought: true },
      { text: "answer", thought: false },
    ]);
    expect(splitter.hasExtracted).toBe(true);
  });

  it("handles multiple think blocks and surrounding text", () => {
    const splitter = new InlineThinkSplitter();
    const segments = [...splitter.push("a<think>b</think>c<think>d</think>e"), ...splitter.flush()];

    expect(segments).toEqual([
      { text: "a", thought: false },
      { text: "b", thought: true },
      { text: "c", thought: false },
      { text: "d", thought: true },
      { text: "e", thought: false },
    ]);
  });

  it("passes plain text through and marks no extraction", () => {
    const splitter = new InlineThinkSplitter();
    const segments = [...splitter.push("hello "), ...splitter.push("world"), ...splitter.flush()];

    expect(segments.every((segment) => !segment.thought)).toBe(true);
    expect(segments.map((segment) => segment.text).join("")).toBe("hello world");
    expect(splitter.hasExtracted).toBe(false);
  });

  it("flushes an unclosed think block as thought text", () => {
    const splitter = new InlineThinkSplitter();
    const segments = [...splitter.push("<think>partial"), ...splitter.flush()];

    expect(segments).toEqual([{ text: "partial", thought: true }]);
  });

  it("does not leak a partial tag prefix as text", () => {
    const splitter = new InlineThinkSplitter();
    expect(splitter.push("answer<")).toEqual([{ text: "answer", thought: false }]);
    // The buffered "<" is part of the open tag, so it must disappear.
    expect(splitter.push("think>hidden</think>!")).toEqual([
      { text: "hidden", thought: true },
      { text: "!", thought: false },
    ]);
  });
});

// ---------------------------------------------------------------------------
// tool-json
// ---------------------------------------------------------------------------

describe("salvageToolArguments", () => {
  it("returns valid JSON objects with no audit", () => {
    const audits: SanitizerAuditEvent[] = [];
    expect(salvageToolArguments('{"path":"a.txt"}', audits)).toEqual({ path: "a.txt" });
    expect(salvageToolArguments("", audits)).toEqual({});
    expect(audits).toEqual([]);
  });

  it("salvages markdown-fenced JSON", () => {
    const audits: SanitizerAuditEvent[] = [];
    const result = salvageToolArguments('```json\n{"limit": 5}\n```', audits);
    expect(result).toEqual({ limit: 5 });
    expect(audits.map((a) => a.rule)).toContain("tool_json_salvaged");
  });

  it("trims trailing garbage and glued extra objects", () => {
    const audits: SanitizerAuditEvent[] = [];
    expect(salvageToolArguments('{"a":1} trailing junk', audits)).toEqual({ a: 1 });
    expect(salvageToolArguments('{"a":1}{"b":2}', audits)).toEqual({ a: 1 });
  });

  it("closes unclosed braces and quotes", () => {
    const audits: SanitizerAuditEvent[] = [];
    expect(salvageToolArguments('{"a": 1, "b": [2, 3', audits)).toEqual({ a: 1, b: [2, 3] });
    expect(salvageToolArguments('{"name": "cut off', audits)).toEqual({ name: "cut off" });
    expect(audits.filter((a) => a.rule === "tool_json_salvaged")).toHaveLength(2);
  });

  it("falls back to _raw when nothing parses", () => {
    const audits: SanitizerAuditEvent[] = [];
    expect(salvageToolArguments("not json at all", audits)).toEqual({ _raw: "not json at all" });
    expect(audits).toEqual([]);
  });
});

describe("ToolCallIdTracker", () => {
  it("generates short deterministic-shaped IDs", () => {
    const tracker = new ToolCallIdTracker();
    const id = tracker.registerCall("read_file");
    expect(id).toMatch(/^call_001_[0-9a-f]{8}$/);
    expect(id.length).toBeLessThanOrEqual(36);
    expect(tracker.registerCall("write_file")).toMatch(/^call_002_[0-9a-f]{8}$/);
  });

  it("keeps an upstream-provided ID", () => {
    const tracker = new ToolCallIdTracker();
    expect(tracker.registerCall("shell", "toolu_abc")).toBe("toolu_abc");
    expect(tracker.resolveResponseId("shell")).toEqual({ id: "toolu_abc", orphan: false });
  });

  it("matches a response back to the registered call by name", () => {
    const tracker = new ToolCallIdTracker();
    const id = tracker.registerCall("lookup");
    expect(tracker.resolveResponseId("lookup")).toEqual({ id, orphan: false });
    expect(tracker.resolveResponseId("lookup", id)).toEqual({ id, orphan: false });
  });

  it("flags an unmatched response as orphan and adopts its ID", () => {
    const tracker = new ToolCallIdTracker();
    expect(tracker.resolveResponseId("ghost", "call_external")).toEqual({
      id: "call_external",
      orphan: true,
    });
    const generated = tracker.resolveResponseId("ghost2");
    expect(generated.orphan).toBe(true);
    expect(generated.id).toMatch(/^call_001_[0-9a-f]{8}$/);
  });
});

// ---------------------------------------------------------------------------
// sse-parser
// ---------------------------------------------------------------------------

describe("ResilientSseParser", () => {
  it("parses LF and CRLF frames, including split CRLF boundaries", () => {
    const parser = new ResilientSseParser();
    expect(parser.push('data: {"a":1}\n\n')).toEqual([{ type: "data", payload: '{"a":1}' }]);
    expect(parser.push('data: {"b":2}\r')).toEqual([]);
    expect(parser.push('\ndata: {"c":3}\r\n')).toEqual([
      { type: "data", payload: '{"b":2}' },
      { type: "data", payload: '{"c":3}' },
    ]);
  });

  it("reassembles a multiline JSON event across LF and split CRLF boundaries", () => {
    const parser = new ResilientSseParser();
    expect(parser.push('data: {"text":\r')).toEqual([]);
    expect(parser.push('\ndata: "hello"}\r')).toEqual([]);
    expect(parser.push('\n\r\n')).toEqual([
      { type: "data", payload: '{"text":\n"hello"}' },
    ]);
  });

  it("keeps multiline reassembly across comments and emits following events", () => {
    const parser = new ResilientSseParser();
    expect(parser.push('data: {"text":\n: keep-alive\n')).toEqual([]);
    expect(parser.push('data: "hello"}\n\n')).toEqual([
      { type: "data", payload: '{"text":\n"hello"}' },
    ]);
    expect(parser.push('data: {"next":1}\ndata: {"after":2}\ndata:[DONE]\n')).toEqual([
      { type: "data", payload: '{"next":1}' },
      { type: "data", payload: '{"after":2}' },
      { type: "done" },
    ]);
  });

  it("reassembles glued frames after a multiline event once it is complete", () => {
    const parser = new ResilientSseParser();
    expect(parser.push('data: {"text":\ndata: "hello"}data: {"b":2}\n')).toEqual([
      { type: "data", payload: '{"text":\n"hello"}' },
      { type: "data", payload: '{"b":2}' },
    ]);
  });

  it("emits a truncated multiline payload once at EOF for JSON validation", () => {
    const parser = new ResilientSseParser();
    expect(parser.push('data: {"text":\ndata: "hello"')).toEqual([]);
    expect(parser.flush()).toEqual([
      { type: "data", payload: '{"text":\n"hello"' },
    ]);
  });

  it("accepts missing space after data: and [DONE]", () => {
    const parser = new ResilientSseParser();
    expect(parser.push('data:{"x":1}\ndata:[DONE]\n')).toEqual([
      { type: "data", payload: '{"x":1}' },
      { type: "done" },
    ]);
  });

  it("splits glued data frames on one line", () => {
    const parser = new ResilientSseParser();
    expect(parser.push('data: {"a":1}data: {"b":2}\n')).toEqual([
      { type: "data", payload: '{"a":1}' },
      { type: "data", payload: '{"b":2}' },
    ]);
  });

  it("does not split a data: marker inside a JSON string", () => {
    const cases = [
      { text: "Example ] data: hello" },
      { text: "}data:demo" },
      { text: 'quote " ] data: héllo \\ end' },
    ];
    for (const value of cases) {
      const parser = new ResilientSseParser();
      const payload = JSON.stringify(value);
      expect(parser.push("data: " + payload + "\n\n")).toEqual([{ type: "data", payload }]);
      expect(JSON.parse(payload)).toEqual(value);
    }
  });

  it("still splits a glued frame after a string containing data:", () => {
    const parser = new ResilientSseParser();
    expect(parser.push('data: {"text":"}data: inside"}data: {"b":2}\n')).toEqual([
      { type: "data", payload: '{"text":"}data: inside"}' },
      { type: "data", payload: '{"b":2}' },
    ]);
  });

  it("keeps a plain text payload intact", () => {
    const parser = new ResilientSseParser();
    expect(parser.push("data: hello ] data: world\n")).toEqual([
      { type: "data", payload: "hello ] data: world" },
    ]);
  });

  it("handles a marker split across input chunks", () => {
    const parser = new ResilientSseParser();
    expect(parser.push('data: {"text":"Example ] da')).toEqual([]);
    expect(parser.push('ta: hello"}\n\n')).toEqual([
      { type: "data", payload: '{"text":"Example ] data: hello"}' },
    ]);
    const glued = new ResilientSseParser();
    expect(glued.push('data: {"a":1}da')).toEqual([]);
    expect(glued.push('ta: {"b":2}\n')).toEqual([
      { type: "data", payload: '{"a":1}' },
      { type: "data", payload: '{"b":2}' },
    ]);
  });

  it("joins a JSON frame split across chunks", () => {
    const parser = new ResilientSseParser();
    expect(parser.push('data: {"cand')).toEqual([]);
    expect(parser.push('idates":[]}\n')).toEqual([{ type: "data", payload: '{"candidates":[]}' }]);
  });

  it("detects a disguised HTTP 200 JSON error body", () => {
    const parser = new ResilientSseParser();
    const error = { code: 400, message: "bad schema" };
    expect(parser.push(`{"error": ${JSON.stringify(error)}}\n`)).toEqual([{ type: "error_json", error }]);
  });

  it("detects an SSE data frame carrying an error", () => {
    const parser = new ResilientSseParser();
    expect(parser.push('data: {"error":{"code":500,"message":"upstream"}}\n')).toEqual([
      { type: "error_json", error: { code: 500, message: "upstream" } },
    ]);
  });

  it("ignores comments/metadata and flushes a trailing line", () => {
    const parser = new ResilientSseParser();
    expect(parser.push(": keep-alive\nevent: message\nid: 7\n")).toEqual([]);
    expect(parser.push('data: {"tail":true}')).toEqual([]);
    expect(parser.flush()).toEqual([{ type: "data", payload: '{"tail":true}' }]);
  });
});

describe("SSE adapter events", () => {
  async function collect<T>(response: Response): Promise<T[]> {
    const seen: T[] = [];
    for await (const event of sseEvents<T>(response)) seen.push(event as T);
    return seen;
  }

  it("delivers valid content containing a data: marker once", async () => {
    const value = { text: "Example ] data: hello" };
    const response = new Response("data: " + JSON.stringify(value) + "\n\n");
    await expect(collect<typeof value>(response)).resolves.toEqual([value]);
  });

  it("reassembles a multiline JSON event exactly once", async () => {
    const value = { text: "hello" };
    const response = new Response('data: {"text":\r\ndata: "hello"}\r\n\r\n');
    await expect(collect<typeof value>(response)).resolves.toEqual([value]);
  });

  it("rejects a truncated multiline JSON event at EOF", async () => {
    const response = new Response('data: {"text":\ndata: "hello"\n');
    await expect(collect<unknown>(response)).rejects.toThrow("malformed SSE JSON");
  });

  it("still fails on malformed JSON", async () => {
    const response = new Response("data: {not json}\n\n");
    await expect(collect<unknown>(response)).rejects.toThrow("malformed SSE JSON");
  });
});
