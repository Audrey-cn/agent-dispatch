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

type Call = NonNullable<GenAIPart["functionCall"]>;

function nameKey(key: string) {
  return /^[a-z][a-z0-9]*(?:[_-][a-z0-9]+)*$/i.test(key) ? key.toLowerCase().replace(/[_-]/g, "") : undefined;
}

function acceptsAlias(property: Record<string, unknown> | undefined, value: unknown) {
  if (typeof property?.type !== "string" || (Object.hasOwn(property, "const") && property.const !== value) ||
      (Array.isArray(property.enum) && !property.enum.includes(value))) return false;
  switch (property.type.toLowerCase()) {
    case "string": return typeof value === "string" && !!value.trim();
    case "integer": return Number.isSafeInteger(value);
    case "number": return Number.isFinite(value);
    default: return false;
  }
}

/** Only move existing scalar values for a one-to-one spelling mismatch. */
function checkedCall(body: GenAIRequestBody, call: Call, repair: boolean): Call | undefined {
  const decls = body.tools?.flatMap(t => t.functionDeclarations ?? []).filter(d => d.name === call.name);
  const decl = decls?.[0];
  if (!decl) return call;
  const json = (decl as { parametersJsonSchema?: Record<string, unknown> }).parametersJsonSchema;
  const schema = decl.parameters ?? json;
  const props = schema?.properties as Record<string, Record<string, unknown>> | undefined;
  if (!props || typeof props !== "object" || !Array.isArray(schema?.required)) return call;
  const args = call.args ?? {};
  const names = Object.keys(props);
  const extra = Object.keys(args).filter(key => !Object.hasOwn(props, key));
  let fixed: Record<string, unknown> | undefined;
  for (const key of schema.required) {
    // Ignore dangling required entries, just as the outbound schema sanitizer does.
    if (typeof key !== "string" || !Object.hasOwn(props, key)) continue;
    const summary = call.name === "run_command" && key === "toolSummary";
    const normalized = nameKey(key);
    const aliases = normalized ? extra.filter(k => nameKey(k) === normalized) : [];
    if (Object.hasOwn(args, key)) {
      if (aliases.length || (summary && (typeof args[key] !== "string" || !args[key].trim()))) return;
      continue;
    }
    if (!repair || !normalized || decls?.length !== 1 || (decl.parameters && json) || aliases.length !== 1 ||
        names.filter(k => nameKey(k) === normalized).length !== 1) return;
    // Never infer command arguments, permission switches, or values the model did not provide.
    if ((call.name === "run_command" && !summary) || /constructor|prototype|permission|bypass|autorun|approv|sandbox/.test(normalized)) return;
    const source = aliases[0]!;
    if (!acceptsAlias(props[key], args[source]) || (summary && typeof args[source] !== "string")) return;
    fixed ??= { ...args };
    fixed[key] = args[source];
    delete fixed[source];
  }
  if (!fixed) return call;
  for (const key of extra) if (Object.hasOwn(fixed, key)) return;
  return { ...call, args: fixed };
}

interface GuardOptions {
  continuation?: boolean;
  repair?: boolean;
  onUnsafeTool?(): void;
}

export class ResponseGuard {
  private states = new Map<number, { filter: ControlText; missing: boolean; visible: boolean; blocked: boolean }>();
  private sentTool = false;
  private unsafeTool = false;
  private readonly issued = new Set<string>();
  private readonly zh: boolean;
  constructor(private readonly body: GenAIRequestBody, private readonly audits: Audit, private readonly options: GuardOptions = {}) {
    const user = body.contents?.findLast(t => t.role === "user" && t.parts.some(p => p.text));
    this.zh = !!user?.parts.some(p => /[\u3400-\u9fff]/.test(p.text ?? ""));
  }

  apply(frame: GenAIStreamFrame, final = false): GenAIStreamFrame {
    if (!frame.candidates?.length) return frame;
    const candidates = frame.candidates.map((cand, offset): Candidate => {
      const index = cand.index ?? offset;
      const state = this.states.get(index) ?? { filter: new ControlText(), missing: false, visible: false, blocked: false };
      this.states.set(index, state);
      const parts: GenAIPart[] = [];
      const filter = state.filter;
      const before = filter.removed;
      for (const original of cand.content?.parts ?? []) {
        let part = original;
        if (part.functionCall) {
          const config = this.body.toolConfig?.functionCallingConfig;
          const allowed = config?.allowedFunctionNames;
          if (config?.mode?.toUpperCase() === "NONE" || (allowed?.length && !allowed.includes(part.functionCall.name)) || (this.options.continuation &&
              (!allowed?.includes(part.functionCall.name) || this.sentTool))) {
            record(this.audits, "response_control_filtered", "Blocked a disallowed tool request");
            state.blocked = true;
            continue;
          }
          const call = part.functionCall;
          if (call.id && this.issued.has(call.id)) {
            record(this.audits, "response_control_filtered", "Blocked a repeated tool call ID before execution");
            state.blocked = true;
            continue;
          }
          const fixed = checkedCall(this.body, call, this.options.repair !== false);
          if (!fixed) {
            state.missing = true;
            record(this.audits, "tool_arguments_missing", "Blocked an incomplete tool call before execution");
            continue;
          }
          if (fixed !== call) {
            part = { ...part, functionCall: fixed };
            record(this.audits, "tool_arg_coerced", "Normalized unambiguous required tool argument names locally");
          }
          if (call.id) this.issued.add(call.id);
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
      if (!this.unsafeTool && (state.missing || state.blocked || filter.toolMarkup)) {
        this.unsafeTool = true;
        this.options.onUnsafeTool?.();
      }
      state.visible ||= parts.some(p => !p.thought && (!!p.text?.trim() || !!p.functionCall || !!p.inlineData || !!p.fileData));
      if (final || cand.finishReason) {
        this.states.delete(index);
        if (!state.visible && (state.blocked || (state.missing && structured(this.body)) ||
            (this.options.continuation && (state.missing || filter.removed)))) {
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

