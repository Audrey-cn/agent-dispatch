import type { GenAIStreamFrame, GenAIRequestBody, StreamMetrics } from "../types.js";

// Stateless clients can resend the same result. Count requests, not unique tool executions.
export function endsWithToolResult(body: GenAIRequestBody): boolean {
  const last = body.contents?.at(-1);
  return !!last && last.role !== "model" && last.parts.some(part => !!part.functionResponse);
}

// Measure normalized gateway frames, including stalls before visible output.
export class StreamTiming {
  private firstOutputAt?: number;
  private firstThoughtAt?: number;
  private lastChunkAt?: number;
  private maxIdle = 0;
  private tool = false;
  private finishReason?: string;
  private observed = false;

  constructor(private readonly start: number) {}

  observe(chunk: string | Uint8Array, now: number): void {
    if (this.lastChunkAt !== undefined) this.maxIdle = Math.max(this.maxIdle, now - this.lastChunkAt);
    this.lastChunkAt = now;
    const line = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    if (!line.startsWith("data:")) return;
    try {
      this.observeFrame(JSON.parse(line.slice(5)) as GenAIStreamFrame, now);
    } catch { /* Opaque frames still contribute to idle time. */ }
  }

  observeFrame(frame: GenAIStreamFrame, now: number) {
    for (const candidate of frame.candidates ?? []) {
      if ((candidate.index ?? 0) !== 0) continue;
      this.observed = true;
      this.lastChunkAt = now;
      if (candidate.finishReason) this.finishReason = candidate.finishReason;
      for (const part of candidate.content?.parts ?? []) {
        if (part.thought) {
          if (this.firstOutputAt === undefined) this.firstThoughtAt ??= now;
        } else if (part.functionCall || part.inlineData || part.fileData || part.text?.trim()) {
          this.firstOutputAt ??= now;
          this.tool ||= !!part.functionCall;
        }
      }
    }
  }

  private responseState(): StreamMetrics["responseState"] {
    if (!this.observed) return undefined;
    if (this.finishReason !== "STOP" || this.firstOutputAt === undefined) return "incomplete";
    return this.tool ? "tool" : "answer";
  }

  finish(now: number) {
    if (this.lastChunkAt === undefined) return {};
    return {
      responseState: this.responseState(),
      firstOutputMs: this.firstOutputAt === undefined ? undefined : Math.round(this.firstOutputAt - this.start),
      thinkingMs: this.firstThoughtAt === undefined ? undefined : Math.round((this.firstOutputAt ?? now) - this.firstThoughtAt),
      maxIdleMs: Math.round(Math.max(this.maxIdle, now - this.lastChunkAt)),
    };
  }
}
