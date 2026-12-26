import { createHash, randomUUID } from "node:crypto";
import type { GenAIRequestBody, GenAIStreamFrame, GenAIFunctionCall, InspectorRecord, TaskContinuity } from "../types.js";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const ttl = 15 * 60_000;
const maxTasks = 256;
const maxStalls = 3;
const maxThoughtStalls = 6;

interface Entry {
  trace: TaskContinuity;
  issued: Map<string, string>;
  expires: number;
  stalls: number;
  replayBlocks: number;
  waiting: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

// Execution identity excludes display metadata and command polling intervals.
// A different command, workspace, sandbox or write payload is a different action.
function effect(call: GenAIFunctionCall) {
  if (!/^(run_command|write_file|replace_file_content|multi_replace_file_content|edit_file|delete_file|send_command_input)$/.test(call.name)) return;
  const args = Object.entries(call.args ?? {}).filter(([key]) =>
    key !== "toolSummary" && key !== "ToolSummary" &&
    !(call.name === "run_command" && ["WaitMsBeforeAsync", "NotificationTimeoutSeconds"].includes(key)));
  return digest([call.name, args.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)]);
}

/** Per gateway, never persisted. Only called on authenticated, streaming GenAI bridge traffic. */
export class DesktopTasks {
  private entries = new Map<string, Entry>();
  constructor(private readonly unconfirmed: (id: string) => void) {}

  clear() {
    for (const entry of this.entries.values()) clearTimeout(entry.timer);
    this.entries.clear();
  }

  open(body: GenAIRequestBody, slot: string) {
    const labels = body.labels as Record<string, unknown> | undefined;
    const config = body.toolConfig?.functionCallingConfig;
    if (labels?.client !== "antigravity-hub" || typeof labels.cascade_id !== "string" ||
        typeof labels.trajectory_id !== "string" || !uuid.test(labels.cascade_id) || !uuid.test(labels.trajectory_id) ||
        config?.mode?.toUpperCase() === "NONE" || body.generationConfig?.responseSchema ||
        body.generationConfig?.responseMimeType?.includes("json") ||
        !body.tools?.some(t => t.functionDeclarations?.some(d =>
          !config?.allowedFunctionNames?.length || config.allowedFunctionNames.includes(d.name)))) return;
    const turns = body.contents ?? [];
    const start = turns.findLastIndex(t => t.role === "user" && t.parts.some(p => p.text?.includes("<USER_REQUEST>")));
    if (start < 0) return;
    const user = turns[start]!.parts.find(p => p.text?.includes("<USER_REQUEST>"))!.text!;
    const key = digest([slot, labels.cascade_id, labels.trajectory_id, start, user]);
    const now = Date.now();
    for (const [k, item] of this.entries) {
      if (item.expires > now) break;
      clearTimeout(item.timer);
      this.entries.delete(k);
    }
    const entry: Entry = this.entries.get(key) ?? {
      trace: { id: randomUUID().slice(0, 12), state: "incomplete", interruptions: 0, resumed: 0,
        receipts: 0, blocked: 0, tokens: 0, usageComplete: true },
      issued: new Map(), stalls: 0, replayBlocks: 0, waiting: false, expires: 0,
    };
    this.entries.delete(key);
    if (this.entries.size >= maxTasks) {
      const oldest = this.entries.keys().next().value!;
      clearTimeout(this.entries.get(oldest)?.timer);
      this.entries.delete(oldest);
    }
    this.entries.set(key, entry);
    entry.expires = now + ttl;
    clearTimeout(entry.timer);
    const trace = entry.trace;
    if (entry.waiting) trace.resumed++;
    entry.waiting = false;
    // Desktop omits call IDs. A result is evidence of a receipt, never proof of success.
    let receipts = 0;
    const acknowledged = new Set<string>();
    let pending: GenAIFunctionCall[] = [];
    for (const turn of turns.slice(start + 1)) {
      if (turn.role === "model") pending = turn.parts.flatMap(p => p.functionCall ? [p.functionCall] : []);
      if (turn.role !== "user" && turn.role !== "function") continue;
      for (const p of turn.parts) {
        const result = p.functionResponse;
        if (!result) continue;
        receipts++;
        // Match by id first, then first pending call with the same name so
        // interleaved or out-of-order tool results do not misalign the queue.
        let index = result.id ? pending.findIndex(c => c.id === result.id) : -1;
        if (index < 0) index = pending.findIndex(c => c.name === result.name);
        if (index < 0) continue;
        const call = pending.splice(index, 1)[0]!;
        if (result.name !== call.name || (result.id && call.id && result.id !== call.id)) continue;
        const id = effect(call);
        if (!id || !entry.issued.has(id) || !result.response ||
            typeof result.response !== "object" || "error" in result.response) continue;
        acknowledged.add(id);
        // Tests may legitimately need to run again after a subsequent edit.
        if (receipts > trace.receipts && /^(write_file|edit_file|replace_file_content|multi_replace_file_content)$/.test(call.name)) {
          for (const [key, name] of entry.issued) if (name === "run_command") entry.issued.delete(key);
        }
      }
    }
    const newReceipts = Math.max(0, receipts - trace.receipts);
    if (newReceipts) {
      entry.stalls = 0;
      entry.replayBlocks = 0;
    }
    trace.receipts = Math.max(trace.receipts, receipts);
    const zh = /[\u3400-\u9fff]/.test(user);
    const inResponse = new Set<string>();
    let thoughtChars = 0;
    let sent = false, answer = false, blocked = false, missingReceipt = false;
    let state: TaskContinuity["state"] = "incomplete";
    return {
      transform(chunk: string | Uint8Array) {
        const raw = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
        if (!raw.startsWith("data:")) return chunk;
        const frame = JSON.parse(raw.slice(5)) as GenAIStreamFrame;
        if (frame.candidates?.length !== 1 || frame.candidates[0]?.index !== 0) return chunk;
        const c = frame.candidates[0];
        let changed = false;
        if (c.content) c.content.parts = c.content.parts.filter(part => {
          const call = part.functionCall;
          if (!call) {
            if (part.thought) thoughtChars += part.text?.trim().length ?? 0;
            answer ||= !part.thought && !!(part.text?.trim() || part.inlineData || part.fileData);
            return true;
          }
          const id = effect(call);
          if (id && (inResponse.has(id) || (trace.interruptions && entry.issued.has(id)))) {
            missingReceipt ||= !acknowledged.has(id);
            trace.blocked++;
            entry.replayBlocks++;
            blocked = changed = true;
            return false;
          }
          if (id) {
            if (entry.issued.size >= 128) entry.issued.delete(entry.issued.keys().next().value!);
            inResponse.add(id);
            entry.issued.set(id, call.name);
          }
          sent = true;
          return true;
        });
        if (c.finishReason) {
          // One opportunity to use an existing receipt. Never replay the operation
          // ourselves, or continue blindly if the outcome is unknown.
          if (blocked && !missingReceipt && !sent && !answer && entry.replayBlocks === 1 &&
              c.finishReason === "STOP" && entry.stalls < maxStalls - 1) {
            c.finishReason = "MAX_TOKENS";
            blocked = false;
            changed = true;
          }
          if (blocked) state = "blocked";
          else if (c.finishReason === "MAX_TOKENS") {
            trace.interruptions++;
            const ceiling = thoughtChars >= 4000 ? maxThoughtStalls : maxStalls;
            state = ++entry.stalls >= ceiling ? "stalled" : "handoff";
          } else if (c.finishReason === "STOP") state = sent ? "tool" : answer ? "answer" : "incomplete";
          if (state === "stalled" || state === "blocked") {
            const message = state === "blocked"
              ? zh ? "已拦截中断后重复的操作。请核对工具回执，再决定是否重试。" : "Repeated action blocked after interruption. Check tool results before retrying."
              : entry.stalls >= maxThoughtStalls
                ? zh ? "连续六次中断，未收到新的工具回执。请核对进度后继续。" : "Six interruptions without new tool results. Check progress before continuing."
                : zh ? "连续三次中断，未收到新的工具回执。请核对进度后继续。" : "Three interruptions without new tool results. Check progress before continuing.";
            c.content ??= { role: "model", parts: [] };
            c.content.parts.push({ text: "\n\n" + message });
            c.finishReason = "STOP";
            changed = true;
          }
        }
        return changed ? "data: " + JSON.stringify(frame) + "\n\n" : chunk;
      },
      finish: (record: InspectorRecord): TaskContinuity => {
        // A broken stream may follow a tool that the client has already seen.
        if (record.statusCode >= 400 && entry.issued.size && state !== "handoff") trace.interruptions++;
        if (record.statusCode >= 400 || (state === "answer" &&
            record.sanitizations.some(a => a.rule === "tool_arguments_missing"))) state = "incomplete";
        trace.state = state;
        trace.tokens += record.usage?.totalTokenCount ?? 0;
        trace.usageComplete &&= !!record.usage && !record.sanitizations.some(a =>
          a.continuation?.usageComplete === false || a.rule === "tool_arguments_retry");
        if (state === "handoff" && this.entries.get(key) === entry) {
          entry.waiting = true;
          entry.timer = setTimeout(() => this.unconfirmed(record.id), 30_000);
          entry.timer.unref();
        }
        return { ...trace, newReceipts };
      },
    };
  }
}
