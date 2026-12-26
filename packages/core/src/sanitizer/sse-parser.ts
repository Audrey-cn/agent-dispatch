/**
 * Tolerant SSE parser: mixed CRLF/LF, missing space after "data:",
 * glued "data:{...}data:{...}" frames, and HTTP-200 JSON error bodies.
 */
export type SseEvent =
  | { type: "data"; payload: string }
  | { type: "done" }
  | { type: "error_json"; error: unknown };

// A physical line includes its field name and CR, but excludes LF. This
// leaves room for base64 for a 10 MiB image plus the surrounding JSON.
const MAX_RAW_LINE_CHARS = 16 * 1024 * 1024;

export class SseRawLineLimitError extends Error {
  constructor() {
    super("Upstream SSE line exceeds the raw buffer limit");
  }
}

export class ResilientSseParser {
  private rawLineLimitExceeded = false;
  private buffer = "";
  private pendingData: { lines: string[]; length: number; scan: JsonScan } | undefined;

  private exceedLimit(): never {
    this.buffer = "";
    this.pendingData = undefined;
    this.rawLineLimitExceeded = true;
    throw new SseRawLineLimitError();
  }

  push(chunk: string): SseEvent[] {
    if (this.rawLineLimitExceeded) throw new SseRawLineLimitError();
    let start = 0;
    let prefixLength = this.buffer.length;
    for (;;) {
      const newline = chunk.indexOf("\n", start);
      const end = newline < 0 ? chunk.length : newline;
      if (prefixLength + end - start > MAX_RAW_LINE_CHARS) {
        this.exceedLimit();
      }
      if (newline < 0) break;
      prefixLength = 0;
      start = newline + 1;
    }
    this.buffer += chunk;
    // Only a new LF can complete a line. Avoid rescanning the retained prefix
    // for CRLF and LF each time an unterminated line receives another chunk.
    return start === 0 ? [] : this.drain(false);
  }

  flush(): SseEvent[] {
    if (this.rawLineLimitExceeded) throw new SseRawLineLimitError();
    return this.drain(true);
  }

  private drain(final: boolean): SseEvent[] {
    const events: SseEvent[] = [];
    this.buffer = this.buffer.replace(/\r\n/g, "\n");

    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      this.processLine(line, events);
      newline = this.buffer.indexOf("\n");
    }

    if (final) {
      const rest = this.buffer.replace(/\r$/, "");
      this.buffer = "";
      if (rest.trim()) this.processLine(rest, events);
      this.finishPending(events);
    }

    return events;
  }

  private processLine(line: string, events: SseEvent[]): void {
    const trimmed = line.trim();
    if (!trimmed) return this.finishPending(events);
    if (trimmed.startsWith(":")) return;

    if (trimmed.startsWith("data:")) {
      const payload = line.trimStart().slice(5).replace(/^ /, "");
      const pending = this.pendingData;
      if (pending) {
        pending.length += 1 + payload.length;
        if (pending.length > MAX_RAW_LINE_CHARS) this.exceedLimit();
        pending.lines.push(payload);
        scanJson(payload, pending.scan);
        if (!pending.scan.stack.length || pending.scan.invalid) this.finishPending(events);
      } else {
        this.emitData(payload, events);
      }
      return;
    }
    if (this.pendingData) return;

    // Non-SSE body (e.g. HTTP 200 with {"error": ...} instead of an event stream).
    const error = parseJsonError(trimmed);
    if (error.hit) events.push({ type: "error_json", error: error.error });
  }

  private finishPending(events: SseEvent[]): void {
    const pending = this.pendingData;
    if (!pending) return;
    this.pendingData = undefined;
    const payload = pending.lines.join("\n");
    if (pending.scan.stack.length || pending.scan.invalid) {
      events.push({ type: "data", payload });
    } else {
      this.emitData(payload, events);
    }
  }

  private emitData(payload: string, events: SseEvent[]): void {
    for (const raw of splitGluedData(payload)) {
      const part = raw.trim();
      if (part === "[DONE]") {
        events.push({ type: "done" });
        continue;
      }
      if (part.startsWith("{") || part.startsWith("[")) {
        const scan: JsonScan = { stack: [], inString: false, escaped: false, invalid: false };
        scanJson(raw, scan);
        if (scan.stack.length && !scan.invalid) {
          this.pendingData = { lines: [raw], length: raw.length, scan };
          return;
        }
      }
      const error = parseJsonError(part);
      if (error.hit) events.push({ type: "error_json", error: error.error });
      else events.push({ type: "data", payload: part });
    }
  }
}

interface JsonScan {
  stack: string[];
  inString: boolean;
  escaped: boolean;
  invalid: boolean;
}

// Scan each fragment once while waiting for the outermost closing delimiter.
function scanJson(fragment: string, scan: JsonScan): void {
  for (const ch of fragment) {
    if (scan.inString) {
      if (scan.escaped) scan.escaped = false;
      else if (ch === "\\") scan.escaped = true;
      else if (ch === '"') scan.inString = false;
    } else if (ch === '"') {
      scan.inString = true;
    } else if (ch === "{" || ch === "[") {
      scan.stack.push(ch === "{" ? "}" : "]");
    } else if (ch === "}" || ch === "]") {
      if (scan.stack.pop() !== ch) scan.invalid = true;
      if (!scan.stack.length || scan.invalid) return;
    } else if (!/[\s,:0-9.eE+\-truefalsn]/.test(ch)) {
      scan.invalid = true;
      return;
    }
  }
}

/** Split "{\"a\":1}data:{\"b\":2}" into its constituent payloads. */
function splitGluedData(payload: string): string[] {
  const parts: string[] = [];
  let rest = payload;

  for (;;) {
    const index = findGluedDataIndex(rest);
    if (index < 0) {
      if (rest.trim()) parts.push(rest);
      return parts;
    }
    const head = rest.slice(0, index).trim();
    if (head) parts.push(head);
    rest = rest.slice(index + "data:".length).replace(/^ /, "");
  }
}

function findGluedDataIndex(text: string): number {
  const first = text.search(/\S/);
  if (first < 0) return -1;
  // A "data:" inside a string literal ("Example ] data: hello") is content,
  // not a glued frame. Only a marker outside every string, at bracket depth
  // zero, right after the closing } or ] of a completed top-level value,
  // starts the next event. Requiring the completed value also leaves plain
  // text payloads intact. Escaped quotes/backslashes are tracked so \" does
  // not end a string early and \\ does not escape the quote after it.
  let inString = false;
  let escaped = false;
  let depth = 0;
  let completedTopLevel = false;
  for (let i = first; i < text.length; i++) {
    const ch = text[i] as string;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (completedTopLevel && depth === 0 && text.startsWith("data:", i)) {
      let before = i - 1;
      while (before >= first && /\s/.test(text[before] as string)) before--;
      if (before >= first && (text[before] === "}" || text[before] === "]")) return i;
    }
    if (ch === "{" || ch === "[") depth++;
    else if ((ch === "}" || ch === "]") && depth > 0) {
      depth--;
      if (depth === 0) completedTopLevel = true;
    }
  }
  return -1;
}

function parseJsonError(text: string): { hit: boolean; error?: unknown } {
  if (!text.startsWith("{")) return { hit: false };
  try {
    const parsed: unknown = JSON.parse(text);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      "error" in parsed &&
      !("candidates" in parsed)
    ) {
      const error = parsed.error;
      if (error !== null && error !== undefined && error !== false && error !== "") {
        return { hit: true, error };
      }
    }
  } catch {
    // not JSON — a regular SSE metadata line
  }
  return { hit: false };
}
