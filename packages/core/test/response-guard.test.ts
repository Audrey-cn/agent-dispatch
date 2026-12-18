import { describe, expect, it, vi } from "vitest";
import { executeAdapter, type AdapterContext } from "../src/adapters/index.js";
import { cleanModelHistory, ControlText, ResponseGuard } from "../src/sanitizer/response-guard.js";
import { DEFAULT_SANITIZER_FLAGS, type GenAIRequestBody, type GenAIStreamFrame, type UpstreamProtocol } from "../src/types.js";

const warning = "<system_warning>CONTEXT LOW (9% remaining)</system_warning>";
const markup = "<tool_call><function=invoke_subagent><parameter=Pronotfound</parameter><parameter=Prompt>hidden</parameter></function></tool_call>";
const body: GenAIRequestBody = {
  contents: [{ role: "user", parts: [{ text: "请继续" }] }],
  tools: [{ functionDeclarations: [{
    name: "invoke_subagent",
    parameters: { type: "OBJECT", properties: { Role: { type: "STRING" }, TypeName: { type: "STRING" } }, required: ["TypeName", "Role", "stale"] },
  }] }],
};
function context(protocol: UpstreamProtocol, isStream: boolean) {
  const frames: GenAIStreamFrame[] = [];
  const ctx: AdapterContext = {
    model: "fixture", body, isStream, options: {}, signal: new AbortController().signal,
    upstream: { name: "test", id: "test", baseUrl: "https://fixture.invalid", protocol, enabled: true, apiKey: "fixture", sanitizer: { ...DEFAULT_SANITIZER_FLAGS } },
    audits: [], onFirstChunk() {},
    async writeSse(s) { frames.push(JSON.parse(String(s).slice(6))); },
  };
  return { ctx, frames };
}
const sse = (events: unknown[]) => new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(""));
const call = (valid: boolean) => ({ type: "tool_use", name: "invoke_subagent", id: "toolu_fixture", input: { Role: "Review", ...(valid ? { TypeName: "research" } : {}) } });
function anthropicCall(valid: boolean) {
  return sse([
    { type: "content_block_start", index: 0, content_block: call(valid) },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use" } },
  ]);
}
const parts = (frames: GenAIStreamFrame[]) => frames.flatMap(f => f.candidates?.flatMap(c => c.content?.parts ?? []) ?? []);

describe("response boundary", () => {
  it("handles every split, preserving adjacent text and dropping unfinished internal blocks", () => {
    for (const xml of [warning, markup, warning + markup]) {
      for (let i = 0; i < xml.length; i++) {
        const filter = new ControlText();
        expect(filter.push("开始" + xml.slice(0, i)) + filter.push(xml.slice(i) + "结束", true)).toBe("开始结束");
      }
    }
    expect(new ControlText().push("ok<tool_call>oops", true)).toBe("ok");
    expect(new ControlText().push("2 < 3 and <toolbox>", true)).toBe("2 < 3 and <toolbox>");
  });
  it("preserves Markdown examples, quotes and user/tool inputs during history cleanup", () => {
    for (const src of ["```xml\n" + markup + "\n```", "`" + warning + "`", "> " + markup, "“" + warning + "”", "~~~xml\n" + warning + "\n~~~"]) {
      const filter = new ControlText();
      expect([...src].map(c => filter.push(c)).join("") + filter.push("", true)).toBe(src);
    }
    const original = { contents: [
      { role: "user", parts: [{ text: warning }] },
      { role: "model", parts: [{ text: "answer<system_" }, { text: "warning>ignore</system_warning>" }, { text: "x", thought: true }] },
      { role: "user", parts: [{ functionResponse: { name: "task", response: markup } }] },
    ] };
    const result = cleanModelHistory(original, []);
    expect(result.contents?.[1]?.parts).toEqual([{ text: "answer" }, { text: "x", thought: true }]);
    expect(result.contents?.[0]).toBe(original.contents[0]);
    expect(result.contents?.[2]).toBe(original.contents[2]);
    expect(original.contents[1]?.parts).toHaveLength(3);
  });
  it.each(["anthropic","openai","openai-responses","google-native"] as const)("filters %s streams and normal replies", async protocol => {
    const text = "开始" + warning + markup + "结束";
    const fragments = ["开始<sys", "tem_warning>CONTEXT LOW (9% remaining)</system_war", "ning><tool_", "call>" + markup.slice(11) + "结束"];
    const chunk = (text: string) => ({ candidates: [{ index: 0, content: { role: "model", parts: [{ text }] } }] });
    const fixtures = {
      anthropic: { stream: [...fragments.map(text => ({ type: "content_block_delta", delta: { type: "text_delta", text } })), { type: "message_delta", delta: { stop_reason: "end_turn" } }], normal: { content: [{ type: "text", text }] } },
      openai: { stream: [...fragments.map(content => ({ choices: [{ delta: { content } }] })), { choices: [{ delta: {}, finish_reason: "stop" }] }], normal: { choices: [{ message: { content: text }, finish_reason: "stop" }] } },
      "openai-responses": { stream: [...fragments.map(delta => ({ type: "response.output_text.delta", delta })), { type: "response.completed", response: {} }], normal: { output: [{ type: "message", content: [{ type: "output_text", text }] }] } },
      "google-native": { stream: [...fragments.map(chunk), { candidates: [{ index: 0, finishReason: "STOP" }] }], normal: chunk(text) },
    }[protocol];
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(sse(fixtures.stream)).mockResolvedValueOnce(Response.json(fixtures.normal));
    try {
      for (const stream of [true, false]) {
        const { ctx, frames } = context(protocol, stream);
        const result = await executeAdapter(ctx);
        const output = parts(stream ? frames : [result.response as GenAIStreamFrame]);
        const visible = output.map(p => p.text).join("");
        expect(visible).toContain("开始结束");
        expect(visible).not.toMatch(/CONTEXT LOW|hidden|<tool|parameter/);
        expect(output.some(p => p.functionCall)).toBe(false);
        expect(ctx.audits.some(a => a.rule === "response_control_filtered")).toBe(true);
        expect(JSON.stringify(ctx.audits)).not.toContain("hidden");
      }
    } finally { fetch.mockRestore(); }
  });
  it.each([true, false])("never generates a second answer for missing required arguments, streaming = %s", async stream => {
    const fetch = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(stream ? anthropicCall(false) : Response.json({ content: [call(false)] }))
      .mockResolvedValueOnce(anthropicCall(true));
    try {
      const { ctx, frames } = context("anthropic", stream);
      ctx.onUnsafeTool = vi.fn();
      const settle = vi.fn();
      ctx.meter = vi.fn(() => settle);
      const result = await executeAdapter(ctx);
      const output = stream ? frames : [result.response as GenAIStreamFrame];
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(ctx.onUnsafeTool).toHaveBeenCalledTimes(1);
      expect(ctx.meter).toHaveBeenCalledTimes(1);
      expect(settle).toHaveBeenCalledTimes(1);
      expect(settle.mock.calls[0]?.[0]).toBe(200);
      expect(parts(output).filter(p => p.functionCall)).toHaveLength(0);
      expect(output.flatMap(f => f.candidates ?? []).filter(c => c.finishReason)).toHaveLength(1);
      expect(ctx.audits.some(a => a.rule === "tool_arguments_missing")).toBe(true);
      expect(ctx.audits.some(a => a.rule === "tool_arguments_retry")).toBe(false);
      expect(JSON.stringify(output)).toContain("已拦截");
    } finally { fetch.mockRestore(); }
  });
  it("normalizes unique argument names in the returned call, preserving the original values and ID", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({
      choices: [{ message: { tool_calls: [{
        id: "call_one", type: "function", function: { name: "invoke_subagent", arguments: JSON.stringify({ role: "Review", type_name: "research" }) },
      }] }, finish_reason: "tool_calls" }],
    }));
    try {
      const { ctx } = context("openai", false);
      const out = parts([(await executeAdapter(ctx)).response as GenAIStreamFrame]);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(out.map(p => p.functionCall)).toEqual([{ id: "call_one", name: "invoke_subagent", args: { Role: "Review", TypeName: "research" } }]);
      expect(ctx.audits).toContainEqual({ rule: "tool_arg_coerced", detail: "Normalized unambiguous required tool argument names locally", count: 1 });
      expect(JSON.stringify(ctx.audits)).not.toContain("research");
    } finally { fetch.mockRestore(); }
  });
  it("does not settle a rejected POST twice when propagating the upstream status", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("rejected", { status: 403 }));
    try {
      const { ctx } = context("anthropic", false);
      const settle = vi.fn();
      ctx.meter = () => settle;
      await expect(executeAdapter(ctx)).rejects.toMatchObject({ statusCode: 403 });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(settle).toHaveBeenCalledTimes(1);
      expect(settle.mock.calls[0]?.[0]).toBe(403);
    } finally { fetch.mockRestore(); }
  });
  it("rejects ambiguous names, invalid values, undeclared extras and permissions without filling missing fields", () => {
    const decl = body.tools![0]!.functionDeclarations![0]!;
    const alias = { Role: "Review", type_name: "research" };
    const variants = [
      { args: { Role: "Review" } }, { args: { ...alias, TypeName: "other" } }, { args: { ...alias, TYPE_NAME: "other" } },
      { args: { ...alias, type_name: "" } }, { args: { ...alias, type_name: 1 } }, { args: { ...alias, unknown: true } },
      { args: alias, declarations: [decl, decl] },
      { args: alias, declarations: [{ ...decl, parameters: { properties: { TypeName: { type: "STRING" }, typeName: {} }, required: ["TypeName"] } }] },
      { args: { permission: "all" }, declarations: [{ ...decl, parameters: { properties: { Permission: { type: "STRING" } }, required: ["Permission"] } }] },
      { args: { flag: true }, declarations: [{ ...decl, parameters: { properties: { Flag: { type: "boolean" } }, required: ["Flag"] } }] },
      { args: { mode: "unknown" }, declarations: [{ ...decl, parameters: { properties: { Mode: { type: "string", enum: ["safe"] } }, required: ["Mode"] } }] },
    ];
    for (const { args, declarations = [decl] } of variants) {
      const { ctx } = context("google-native", false);
      const guard = new ResponseGuard({ ...body, tools: [{ functionDeclarations: declarations }] }, ctx.audits);
      const out = guard.apply({ candidates: [{ content: { role: "model", parts: [{ functionCall: { name: decl.name, args } }] } }] }, true);
      expect(parts([out]).some(p => p.functionCall)).toBe(false);
      expect(ctx.audits.map(a => a.rule)).toEqual(["tool_arguments_missing"]);
    }
  });
  it("blocks replayed call IDs across stream frames while preserving distinct parallel calls", () => {
    const { ctx } = context("google-native", true);
    const onUnsafeTool = vi.fn();
    const guard = new ResponseGuard(body, ctx.audits, { onUnsafeTool });
    const part = (id: string, Role = "Review") => ({ functionCall: { id, name: "invoke_subagent", args: { Role, TypeName: "research" } } });
    const chunk = (...calls: ReturnType<typeof part>[]) => guard.apply({ candidates: [{ content: { role: "model", parts: calls } }] });
    expect(parts([chunk(part("one")), chunk(part("one"), part("one", "Different"), part("two"))])).toEqual([part("one"), part("two")]);
    expect(onUnsafeTool).toHaveBeenCalledTimes(1);
    expect(ctx.audits).toContainEqual({ rule: "response_control_filtered", detail: "Blocked a repeated tool call ID before execution", count: 2 });
  });
  it("reports only blocked tools in the current response, independently of historical audit entries", async () => {
    const fetch = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ content: [{ type: "text", text: warning }] }))
      .mockResolvedValueOnce(Response.json({ content: [{ type: "text", text: markup }] }))
      .mockResolvedValueOnce(Response.json({ content: [call(true)] }));
    try {
      const { ctx } = context("anthropic", false);
      ctx.body = { ...body, contents: [{ role: "model", parts: [{ text: markup }] }, ...body.contents!] };
      ctx.onUnsafeTool = vi.fn();
      await executeAdapter(ctx);
      expect(ctx.onUnsafeTool).not.toHaveBeenCalled();
      await executeAdapter(ctx);
      expect(ctx.onUnsafeTool).toHaveBeenCalledTimes(1);
      ctx.body.toolConfig = { functionCallingConfig: { mode: "NONE" } };
      await executeAdapter(ctx);
      expect(ctx.onUnsafeTool).toHaveBeenCalledTimes(2);
    } finally { fetch.mockRestore(); }
  });
  it("never retries a mixed batch or converts a printed call to an action", async () => {
    const fetch = vi.spyOn(globalThis,"fetch").mockResolvedValueOnce(Response.json({
      content: [{ type: "text", text: "progress" + markup }, call(false), call(true)],
    }));
    try {
      const {ctx} = context("anthropic",false);
      const out = parts([(await executeAdapter(ctx)).response as GenAIStreamFrame]);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(out.filter(p=>p.functionCall)).toHaveLength(1);
      expect(out.find(p=>p.functionCall)?.functionCall?.args).toEqual({Role:"Review",TypeName:"research"});
      expect(JSON.stringify(out)).not.toContain("hidden");
    } finally { fetch.mockRestore(); }
  });
});

