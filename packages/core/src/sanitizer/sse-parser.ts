/**
 * Tolerant SSE parser: mixed CRLF/LF, missing space after "data:",
 * glued "data:{...}data:{...}" frames, and HTTP-200 JSON error bodies.
 */
export type SseEvent =
  | { type: "data"; payload: string }
  | { type: "done" }
  | { type: "error_json"; error: unknown };

export class ResilientSseParser {
  private buffer = "";

  push(chunk: string): SseEvent[] {
    this.buffer += chunk;
    return this.drain(false);
  }

  flush(): SseEvent[] {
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
    }

    return events;
  }

  private processLine(line: string, events: SseEvent[]): void {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith(":")) return;

    if (trimmed.startsWith("data:")) {
      // shortcut: each data: line is treated as a full frame (GenAI SSE); upgrade if multi-line data fields are needed.
      const payload = trimmed.slice("data:".length);
      for (const part of splitGluedData(payload)) {
        if (part === "[DONE]") {
          events.push({ type: "done" });
          continue;
        }
        const error = parseJsonError(part);
        if (error.hit) events.push({ type: "error_json", error: error.error });
        else events.push({ type: "data", payload: part });
      }
      return;
    }

    // Non-SSE body (e.g. HTTP 200 with {"error": ...} instead of an event stream).
    const error = parseJsonError(trimmed);
    if (error.hit) events.push({ type: "error_json", error: error.error });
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
  let index = text.indexOf("data:");
  while (index >= 0) {
    let before = index - 1;
    while (before >= 0 && /\s/.test(text[before] as string)) before--;
    if (before >= 0 && (text[before] === "}" || text[before] === "]")) return index;
    index = text.indexOf("data:", index + "data:".length);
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
