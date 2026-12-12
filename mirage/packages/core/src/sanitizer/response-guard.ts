import { isDeepStrictEqual } from "node:util";
import type { GenAIPart, GenAIRequestBody, GenAIStreamFrame, SanitizerAuditEvent } from "../types.js";

// These delimiters belong to the agent protocol. Never deserialize text into a tool call.
const tags = ["<system_warning>", "<tool_call>"] as const;
type Audit = SanitizerAuditEvent[];
type Candidate = NonNullable<GenAIStreamFrame["candidates"]>[number];

function record(audits: Audit, rule: SanitizerAuditEvent["rule"], detail: string) {
  const prior = audits.find(a => a.rule === rule && a.detail === detail);
  if (prior) prior.count = (prior.count ?? 1) + 1;
  else audits.push({ rule, detail, count: 1 });
}

/** Incremental, per candidate. Keep only a partial delimiter, never the discarded payload. */
export class ControlText {
  private pending = "";
  private closing = "";
  private code = "";
  private line = "";
  removed = 0;
  toolMarkup = false;

  push(chunk: string, final = false): string {
    if (!this.pending && !this.closing && !/[<~`]/.test(chunk)) {
      this.line = (this.line + chunk).slice(-96).split("\n").at(-1) ?? "";
      return chunk;
    }
    const src = this.pending + chunk;
    this.pending = "";
    let out = "";
    let i = 0;
    while (i < src.length) {
      if (this.closing) {
        const close = this.closing === "</tool_call>" ? /<\/tool_call>/ig : /<\/system_warning>/ig;
        close.lastIndex = i;
        const pos = close.exec(src)?.index ?? -1;
        if (pos < 0) {
          if (!final) this.pending = src.slice(Math.max(i, src.length - this.closing.length + 1));
          break;
        }
        i = pos + this.closing.length;
        this.closing = "";
        continue;
      }
      const ch = src[i]!;
      if (ch === "`" || ch === "~") {
        let end = i + 1;
        while (src[end] === ch) end++;
        if (end === src.length && !final && end - i < 128) { this.pending = src.slice(i); break; }
        const run = src.slice(i, end);
        if (this.code === run) this.code = "";
        else if (!this.code && (ch === "`" || run.length >= 3)) this.code = run;
        out += run;
        this.line = (this.line + run).slice(-96);
        i = end;
        continue;
      }
      if (!this.code && ch === "<" && !/^\s*>|[\\“‘"']$|(?:示例|例如|标签|example|literal|tag)\s*[:：]?\s*$/i.test(this.line)) {
        const prefix = src.slice(i, i + 16).toLowerCase();
        const tag = tags.find(t => prefix.startsWith(t));
        if (!final && !tag && tags.some(t => t.startsWith(prefix))) { this.pending = src.slice(i); break; }
        if (tag) {
          this.closing = "</" + tag.slice(1);
          this.removed++;
          this.toolMarkup ||= tag === "<tool_call>";
          i += tag.length;
          continue;
        }
      }
      out += ch;
      this.line = ch === "\n" ? "" : (this.line + ch).slice(-96);
      i++;
    }
    return out;
  }
}

function structured(body: GenAIRequestBody) {
  const config = body.generationConfig;
  return !!(config?.responseSchema || config?.responseMimeType?.includes("json"));
}

export function cleanModelHistory(body: GenAIRequestBody, audits: Audit): GenAIRequestBody {
  if (!body.contents) return body;
  let changed = false;
  const contents = body.contents.map(turn => {
    if (turn.role !== "model" && turn.role !== "assistant") return turn;
    if (!turn.parts.some(p => !p.thought && p.text?.includes("<"))) return turn;
    const filter = new ControlText();
    let last = -1;
    turn.parts.forEach((p, i) => { if (p.text && !p.thought) last = i; });
    const parts = turn.parts.flatMap((part, i) => {
      if (!part.text || part.thought) return [part];
      const text = filter.push(part.text, i === last);
      return text ? [{ ...part, text }] : [];
    });
    if (!filter.removed) return turn;
    changed = true;
    record(audits, "response_control_filtered", "Removed agent control markup from model history");
    return { ...turn, parts: parts.length ? parts : [{ text: "[Internal control message omitted]" }] };
  });
  return changed ? { ...body, contents } : body;
}

function missingArguments(body: GenAIRequestBody, call: NonNullable<GenAIPart["functionCall"]>) {
  const decl = body.tools?.flatMap(t => t.functionDeclarations ?? []).find(d => d.name === call.name);
  const schema = decl?.parameters ?? (decl as { parametersJsonSchema?: Record<string, unknown> } | undefined)?.parametersJsonSchema;
  const props = schema?.properties;
  // Ignore dangling required entries, just as the outbound schema sanitizer does.
  if (!props || typeof props !== "object" || !Array.isArray(schema?.required)) return [];
  return schema.required.filter((key): key is string => typeof key === "string" &&
    Object.hasOwn(props, key) && !Object.hasOwn(call.args ?? {}, key));
}

type Call = NonNullable<GenAIPart["functionCall"]>;
type Args = NonNullable<Call["args"]>;

function inspectSummary(body: GenAIRequestBody, call: Call, missing: string[]) {
  if (call.name !== "run_command" || !call.args) return;
  const decls = body.tools?.flatMap(t => t.functionDeclarations ?? []).filter(d => d.name === call.name);
  if (decls?.length !== 1) return;
  const decl = decls[0]!;
  const schema = decl.parameters ?? (decl as { parametersJsonSchema?: Record<string, unknown> }).parametersJsonSchema;
  const props = schema?.properties as Record<string, { type?: string }> | undefined;
  if (!props || !Array.isArray(schema?.required) || !schema.required.includes("toolSummary") ||
      String(props.toolSummary?.type).toLowerCase() !== "string" ||
      Object.keys(props).filter(k => k.toLowerCase() === "toolsummary").length !== 1) return;
  const keys = Object.keys(call.args).filter(k => k.toLowerCase() === "toolsummary");
  if (keys.length > 1) return "invalid";
  if (missing.some(k => k !== "toolSummary")) return;
  if (!keys.length) return "missing";
  const value = call.args[keys[0]!];
  if (typeof value !== "string" || !value.trim()) return "invalid";
  if (keys[0] === "ToolSummary") return "alias";
  if (keys[0] !== "toolSummary") return "invalid";
}

export class RetryIncompleteTool extends Error {
  constructor(readonly command?: Args) { super("Incomplete tool request"); }
}

// Only a short, standalone announcement of the next step, never a partial answer.
const progress = /^(?:(?:现在|接下来|我来|正在)(?:运行|执行)(?:一下)?(?:测试|检查|验算)|now (?:running|executing) (?:the )?(?:actual )?(?:tests?|checks?))[。：:.！!]?$/i;

export class ResponseGuard {
  private states = new Map<number, { filter: ControlText; missing: boolean; visible: boolean; blocked: boolean }>();
  private sentTool = false;
  private anyOutput = false;
  private preamble = "";
  private unsafe = false;
  private rejected = 0;
  private command?: Args;
  private readonly zh: boolean;
  constructor(private readonly body: GenAIRequestBody, private readonly audits: Audit, private readonly canRetry: boolean, private readonly continuation = false, private readonly correction?: Args, private readonly repairMetadata = true) {
    const user = body.contents?.findLast(t => t.role === "user" && t.parts.some(p => p.text));
    this.zh = !!user?.parts.some(p => /[\u3400-\u9fff]/.test(p.text ?? ""));
  }

  apply(frame: GenAIStreamFrame, final = false): GenAIStreamFrame {
    if (!frame.candidates?.length) return frame;
    this.unsafe ||= frame.candidates.length !== 1 || !!frame.error || structured(this.body);
    const candidates = frame.candidates.map((cand, offset): Candidate => {
      const index = cand.index ?? offset;
      const state = this.states.get(index) ?? { filter: new ControlText(), missing: false, visible: false, blocked: false };
      this.states.set(index, state);
      const parts: GenAIPart[] = [];
      const filter = state.filter;
      const before = filter.removed;
      this.unsafe ||= index !== 0 || !!cand.groundingMetadata || this.states.size > 1;
      for (const original of cand.content?.parts ?? []) {
        let part = original;
        if (part.functionCall) {
          const config = this.body.toolConfig?.functionCallingConfig;
          const allowed = config?.allowedFunctionNames;
          if (config?.mode?.toUpperCase() === "NONE" || (allowed?.length && !allowed.includes(part.functionCall.name)) || (this.continuation &&
              (!allowed?.includes(part.functionCall.name) || this.sentTool))) {
            record(this.audits, "response_control_filtered", "Blocked a disallowed tool request");
            state.blocked = this.unsafe = true;
            continue;
          }
          const call = part.functionCall;
          const missing = missingArguments(this.body, call);
          const summary = inspectSummary(this.body, call, missing);
          if (summary === "alias" && this.repairMetadata) {
            const { ToolSummary, ...rest } = call.args!;
            part = { ...part, functionCall: { ...call, args: { ...rest, toolSummary: ToolSummary } } };
            record(this.audits, "tool_arg_coerced", "Normalized run_command.ToolSummary to toolSummary");
          } else if (missing.length || summary === "invalid") {
            this.rejected++;
            state.missing = true;
            if (summary === "missing") this.command = call.args;
            if (summary === "invalid") this.unsafe = true;
            record(this.audits, "tool_arguments_missing", summary === "missing" ?
              "Blocked run_command missing toolSummary" : "Blocked an incomplete tool call before execution");
            continue;
          }
          if (this.correction) {
            const { toolSummary, ...rest } = part.functionCall!.args ?? {};
            if (this.sentTool || call.name !== "run_command" || typeof toolSummary !== "string" ||
                !toolSummary.trim() || !isDeepStrictEqual(rest, this.correction)) {
              record(this.audits, "response_control_filtered", "Rejected changed or repeated command during metadata repair");
              state.blocked = true;
              continue;
            }
          }
          this.sentTool = true;
        }
        if (!part.thought && part.text && !structured(this.body)) {
          const text = filter.push(part.text);
          if (text) parts.push({ ...part, text });
        } else parts.push(part);
      }
      if (filter.removed > before) record(this.audits, "response_control_filtered", "Removed agent control markup from reply");
      if (final || cand.finishReason) {
        const tail = filter.push("", true);
        if (tail) parts.push({ text: tail });
      }
      for (const p of parts) {
        if (!p.thought && p.text && this.preamble.length <= 80) this.preamble += p.text.slice(0, 81);
        this.unsafe ||= !!(p.fileData || p.inlineData);
      }
      state.visible ||= parts.some(p => !p.thought && (!!p.text?.trim() || !!p.functionCall || !!p.inlineData || !!p.fileData));
      this.anyOutput ||= state.visible;
      if (final || cand.finishReason) {
        this.states.delete(index);
        const progressOnly = this.command && this.preamble.length <= 80 && progress.test(this.preamble.trim());
        if (state.missing && this.canRetry && !this.unsafe && !this.sentTool && this.rejected === 1 &&
            !filter.removed && (!this.anyOutput || progressOnly) && frame.candidates?.length === 1 &&
            index === 0 && (cand.finishReason === "STOP" || !cand.finishReason)) {
          throw new RetryIncompleteTool(this.command);
        }
        if (!state.visible && (state.blocked || (this.continuation && (state.missing || filter.removed)))) {
          return { ...cand, content: undefined, finishReason: "OTHER" };
        }
        if ((state.missing || filter.toolMarkup) && !structured(this.body)) {
          parts.push({ text: this.zh ? "\n\n[已拦截格式异常的工具调用，请检查请求记录。]" :
            "\n\n[Malformed tool call blocked. Check Requests for details.]" });
        } else if (filter.removed && !state.visible) {
          parts.push({ text: this.zh ? "[已过滤内部提示，模型未返回正文。]" : "[Internal notice filtered. No answer returned.]" });
        }
      }
      if (!parts.length && !cand.content) return cand;
      return { ...cand, content: { ...cand.content, role: "model", parts } };
    });
    return { ...frame, candidates };
  }

  flush(): GenAIStreamFrame | undefined {
    const candidates = Array.from(this.states.keys(), index => ({ index }));
    if (!candidates.length) return;
    const frame = this.apply({ candidates }, true);
    if (frame.candidates?.some(c => c.content?.parts.length)) return frame;
  }
}

