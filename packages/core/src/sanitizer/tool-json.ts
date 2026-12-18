/**
 * Salvage dirty/truncated tool-call argument JSON and assign stable tool call IDs.
 */
import type { SanitizerAuditEvent } from "../types.js";

/** Executable arguments require a complete object. Never guess missing command bytes or choose one of two objects. */
export function completeToolArguments(raw: string, repair: boolean, audits: SanitizerAuditEvent[]) {
  const direct = tryParseObject(raw || "{}");
  if (direct || !repair) return direct;
  const fenced = /^`{3}(?:json)?\s*([\s\S]*?)`{3}$/i.exec(raw.trim())?.[1] ?? raw;
  const parsed = tryParseObject(stripTrailingCommas(escapeControlCharsInStrings(fenced)));
  if (parsed) audits.push({ rule: "tool_json_salvaged", detail: "Repaired complete tool arguments JSON" });
  return parsed;
}

export function salvageToolArguments(raw: string, audits: SanitizerAuditEvent[]): Record<string, unknown> {
  const direct = tryParseObject(raw || "{}");
  if (direct) return direct;

  const fenced = stripCodeFences(raw);
  const candidates = new Set<string>();
  for (const base of [raw, fenced]) {
    const cleaned = stripTrailingCommas(escapeControlCharsInStrings(base));
    for (const variant of [base, cleaned]) {
      addCandidate(candidates, variant);
      addCandidate(candidates, extractBalancedObject(variant));
      addCandidate(candidates, closeUnclosedJson(variant));
    }
  }

  for (const candidate of candidates) {
    const parsed = tryParseObject(candidate);
    if (parsed) {
      audits.push({ rule: "tool_json_salvaged", detail: "Salvaged malformed tool arguments JSON" });
      return parsed;
    }
  }

  return { _raw: raw };
}

export class ToolCallIdTracker {
  private readonly byName = new Map<string, string>();
  private readonly ids = new Set<string>();
  private sequence = 0;

  registerCall(name: string, existingId?: string): string {
    const id = existingId ?? this.nextId(name);
    this.byName.set(name, id);
    this.ids.add(id);
    return id;
  }

  resolveResponseId(name: string, existingId?: string): { id: string; orphan: boolean } {
    if (existingId && this.ids.has(existingId)) return { id: existingId, orphan: false };
    const known = this.byName.get(name);
    if (known) return { id: known, orphan: false };
    const id = existingId ?? this.nextId(name);
    this.byName.set(name, id);
    this.ids.add(id);
    return { id, orphan: true };
  }

  private nextId(name: string): string {
    this.sequence++;
    const hash = fnv1a(name).toString(16).padStart(8, "0").slice(-8);
    return `call_${String(this.sequence).padStart(3, "0")}_${hash}`;
  }
}

function tryParseObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fall through to the next salvage candidate
  }
  return undefined;
}

function addCandidate(set: Set<string>, value: string): void {
  const trimmed = value.trim();
  if (trimmed) set.add(trimmed);
}

function stripCodeFences(text: string): string {
  const match = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  return match?.[1]?.trim() ?? text;
}

/** Slice off trailing garbage and glued JSON after the first balanced object. */
function extractBalancedObject(text: string): string {
  const start = text.indexOf("{");
  if (start < 0) return text;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth++;
    else if (char === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return text;
}

/** Close unterminated strings/brackets/braces so a truncated payload parses. */
function closeUnclosedJson(text: string): string {
  const start = text.indexOf("{");
  if (start < 0) return text;

  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") stack.push("}");
    else if (char === "[") stack.push("]");
    else if (char === "}" || char === "]") stack.pop();
  }

  let closed = text.slice(start);
  if (inString) closed += '"';
  while (stack.length > 0) closed += stack.pop() ?? "";
  return stripTrailingCommas(closed);
}

/** Escape raw unescaped newlines/tabs inside JSON string literals (common in DeepSeek/MiMo code arguments). */
function escapeControlCharsInStrings(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        out += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = false;
        out += ch;
        continue;
      }
      if (ch === "\n") { out += "\\n"; continue; }
      if (ch === "\r") { out += "\\r"; continue; }
      if (ch === "\t") { out += "\\t"; continue; }
      out += ch;
      continue;
    }
    if (ch === '"') inString = true;
    out += ch;
  }
  return out;
}

/** Remove trailing commas before `}` or `]` outside of string literals (common in Qwen/MiniMax/Doubao). */
function stripTrailingCommas(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j]!)) j++;
      if (text[j] === "}" || text[j] === "]") continue;
    }
    out += ch;
  }
  return out;
}

function fnv1a(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}
