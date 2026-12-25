/**
 * Tolerant SSE parser: mixed CRLF/LF, missing space after "data:",
 * glued "data:{...}data:{...}" frames, multiline data fields, and HTTP-200 JSON error bodies.
 */
const MAX_PENDING_DATA_CHARS = 8 * 1024 * 1024;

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
  private pendingData: string | null = null;

  push(chunk: string): SseEvent[] {
    if (this.rawLineLimitExceeded) throw new SseRawLineLimitError();
    let start = 0;
    let prefixLength = this.buffer.length;
    for (;;) {
      const newline = chunk.indexOf("\n", start);
      const end = newline < 0 ? chunk.length : newline;
      if (prefixLength + end - start > MAX_RAW_LINE_CHARS) {
        this.buffer = "";
        this.rawLineLimitExceeded = true;
        throw new SseRawLineLimitError();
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
      this.flushPending(events);
    }

    return events;
  }

  private processLine(line: string, events: SseEvent[]): void {
    const trimmed = line.trim();
    if (!trimmed) {
      this.flushPending(events);
      return;
    }
    if (trimmed.startsWith(":")) return;

    if (trimmed.startsWith("data:")) {
      const payload = trimmed.slice("data:".length).trim();
      if (!payload && this.pendingData === null) return;
      this.acceptData(payload, events);
      return;
    }

    // Non-SSE body (e.g. HTTP 200 with {"error": ...} instead of an event stream).
    const error = parseJsonError(trimmed);
    if (error.hit) events.push({ type: "error_json", error: error.error });
  }

  private acceptData(payload: string, events: SseEvent[]): void {
    const combined = this.pendingData === null ? payload : `${this.pendingData}\n${payload}`;
    this.pendingData = null;
    const parts = splitGluedData(combined);
    for (const [index, part] of parts.entries()) {
      const last = index === parts.length - 1;
      if (last && part !== "[DONE]" && isIncompleteJson(part)) {
        // Hold only an incomplete JSON value. Complete single-line frames and
        // plain text still emit immediately without waiting for a blank line.
        // Oversized incomplete frames are emitted for JSON validation instead
        // of buffering an unbounded event from a stalled or malicious stream.
        if (part.length <= MAX_PENDING_DATA_CHARS) this.pendingData = part;
        else this.emit(part, events);
      } else {
        this.emit(part, events);
      }
    }
  }

  private flushPending(events: SseEvent[]): void {
    if (this.pendingData === null) return;
    const pending = this.pendingData;
    this.pendingData = null;
    for (const part of splitGluedData(pending)) {
      // Emit even if still incomplete: the adapter's JSON.parse rejects it
      // rather than treating a truncated event as a successful frame.
      this.emit(part, events);
    }
  }

  private emit(part: string, events: SseEvent[]): void {
    if (part === "[DONE]") {
      events.push({ type: "done" });
      return;
    }
    const error = parseJsonError(part);
    if (error.hit) events.push({ type: "error_json", error: error.error });
    else events.push({ type: "data", payload: part });
  }
}

function isIncompleteJson(text: string): boolean {
  const first = text.search(/\S/);
  if (first < 0) return false;
  if (text[first] !== "{" && text[first] !== "[") return false;
  try {
    JSON.parse(text);
    return false;
  } catch {
    return true;
  }
}

/** Split "{\"a\":1}data:{\"b\":2}" into its constituent payloads. */
function splitGluedData(payload: string): string[] {
  const parts: string[] = [];
  let rest = payload;

  for (;;) {
    const index = findGluedDataIndex(rest);
    if (index < 0) {
      const tail = rest.trim();
      if (tail) parts.push(tail);
      return parts;
    }
    const head = rest.slice(0, index).trim();
    if (head) parts.push(head);
    rest = rest.slice(index + "data:".length);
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
      return { hit: true, error: (parsed as { error: unknown }).error };
    }
  } catch {
    // not JSON — a regular SSE metadata line
  }
  return { hit: false };
}
