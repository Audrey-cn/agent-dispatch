import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite, isMissing } from "../config/atomic.js";
import type { InspectorRecord, SanitizerAuditEvent, StreamMetrics } from "../types.js";

export interface RedactedErrorLogEntry extends StreamMetrics {
  clientKeyId?: string;
  clientName?: string;
  continuity?: InspectorRecord["continuity"];
  id: string;
  timestamp: string;
  slotId: string;
  upstreamId: string;
  upstreamName: string;
  protocol: InspectorRecord["protocol"];
  targetModel: string;
  isStream: boolean;
  statusCode: number;
  ttfbMs?: number;
  totalMs: number;
  hasImages: boolean;
  imageCount: number;
  toolCount: number;
  turnCount?: number;
  estimatedInputTokens?: number;
  errorMessage?: string;
  failoverAttempts: InspectorRecord["failoverAttempts"];
  sanitizations: SanitizerAuditEvent[];
}

const MAX_ERROR_LOGS = 200;

function redactSystemMessage(message: string): string {
  return message
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi, "[redacted]")
    .replace(/\b(?:authorization|api[_-]?key|token|password|secret)\s*[:=]\s*[^\s,;]+/gi, "[redacted]")
    .replace(/\b(?:https?|wss?):\/\/[^\s/@]+:[^\s/@]+@/gi, "[redacted-url]")
    .replace(/(?:\/Users\/|\/home\/|[A-Za-z]:\\)[^\s"']+/g, "[path]")
    .slice(0, 300);
}

export function toRedactedErrorEntry(record: InspectorRecord): RedactedErrorLogEntry {
  return {
    id: record.id,
    timestamp: record.timestamp,
    slotId: record.slotId,
    clientKeyId: record.clientKeyId,
    clientName: record.clientName,
    upstreamId: record.upstreamId,
    upstreamName: record.upstreamName,
    protocol: record.protocol,
    targetModel: record.targetModel,
    isStream: record.isStream,
    statusCode: record.statusCode,
    ...(record.ttfbMs !== undefined ? { ttfbMs: Math.round(record.ttfbMs) } : {}),
    retryAfterSeconds: record.retryAfterSeconds,
    hasToolResult: record.hasToolResult,
    responseState: record.responseState,
    firstOutputMs: record.firstOutputMs,
    thinkingMs: record.thinkingMs,
    maxIdleMs: record.maxIdleMs,
    continuity: record.continuity,
    totalMs: Math.round(record.totalMs),
    ...(record.billing ? { billing: record.billing } : {}),
    hasImages: record.hasImages,
    imageCount: record.imageCount,
    toolCount: record.toolCount,
    ...(typeof record.inboundSummary?.turnCount === "number" ? { turnCount: record.inboundSummary.turnCount } : {}),
    ...(typeof record.inboundSummary?.estimatedInputTokens === "number"
      ? { estimatedInputTokens: record.inboundSummary.estimatedInputTokens }
      : {}),
    ...(record.errorMessage ? { errorMessage: record.errorMessage.slice(0, 300) } : {}),
    failoverAttempts: record.failoverAttempts.map(a => ({
      upstreamId: a.upstreamId,
      model: a.model,
      ...(a.statusCode !== undefined ? { statusCode: a.statusCode } : {}),
      error: a.error.slice(0, 240),
    })),
    sanitizations: record.sanitizations,
  };
}

export class ErrorLogStore {
  private readonly filePath: string;
  private entries: RedactedErrorLogEntry[] = [];

  constructor(dataDir: string) {
    this.filePath = join(dataDir, "error-logs.jsonl");
    this.load();
  }

  private load(): void {
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed: RedactedErrorLogEntry[] = [];
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          parsed.push(JSON.parse(trimmed) as RedactedErrorLogEntry);
        } catch {
          // Skip corrupted line safely.
        }
      }
      this.entries = parsed.slice(-MAX_ERROR_LOGS);
    } catch (error) {
      if (!isMissing(error)) {
        // Ignore read error gracefully.
      }
      this.entries = [];
    }
  }

  private persist(): void {
    const content = this.entries.map(e => JSON.stringify(e)).join("\n") + (this.entries.length ? "\n" : "");
    atomicWrite(this.filePath, content);
  }

  recordIfNotable(record: InspectorRecord): void {
    const hasNotableAudit = record.sanitizations.some(
      a => a.rule === "failover_triggered" || a.rule === "context_overflow_failover" || a.rule === "prompt_cache_downgraded" || a.rule === "thinking_runaway_rescued" || a.rule === "continuation_stopped" ||
        a.rule === "tool_arguments_missing" || a.rule === "response_control_filtered" || a.rule === "rate_limited" ||
        ["global_failover", "image_rejected", "vision_relay_failed", "web_search_unavailable"].includes(a.rule),
    );
    const interrupted = record.continuity && ["stalled", "blocked", "incomplete"].includes(record.continuity.state);
    if (record.statusCode < 400 && !hasNotableAudit && !interrupted) return;
    this.entries.push(toRedactedErrorEntry(record));
    if (this.entries.length > MAX_ERROR_LOGS) {
      this.entries = this.entries.slice(-MAX_ERROR_LOGS);
    }
    this.persist();
  }

  recordSystemError(source: string, message: string): void {
    this.entries.push({
      id: "system-" + randomUUID(),
      timestamp: new Date().toISOString(),
      slotId: source,
      upstreamId: source,
      upstreamName: source,
      protocol: "openai",
      targetModel: source,
      isStream: false,
      statusCode: 500,
      totalMs: 0,
      hasImages: false,
      imageCount: 0,
      toolCount: 0,
      errorMessage: redactSystemMessage(message),
      failoverAttempts: [],
      sanitizations: [],
    });
    if (this.entries.length > MAX_ERROR_LOGS) {
      this.entries = this.entries.slice(-MAX_ERROR_LOGS);
    }
    this.persist();
  }

  list(): RedactedErrorLogEntry[] {
    return [...this.entries].reverse();
  }

  clear(): void {
    this.entries = [];
    this.persist();
  }
}
