import type { GenAIRequestBody, InspectorRecord } from "../types.js";

export class InspectorRingBuffer {
  private readonly records: InspectorRecord[] = [];
  private readonly listeners = new Set<(record: InspectorRecord) => void>();
  private readonly capacity: number;

  constructor(capacity = 100) {
    this.capacity = Math.min(100, Math.max(1, Math.floor(capacity) || 100));
  }

  private readonly buckets = new Map<number, {
    second: number; requests: number; fixes: number; samples: number; total: number;
  }>();

  fiveMinutes(now = Date.now()) {
    const end = Math.floor(now / 1000);
    let requests = 0, fixes = 0, samples = 0, total = 0;
    for (const b of this.buckets.values()) {
      if (b.second <= end - 300 || b.second > end) continue;
      requests += b.requests;
      fixes += b.fixes;
      samples += b.samples;
      total += b.total;
    }
    return { requests, fixes, samples, firstOutputMs: samples ? Math.round(total / samples) : null };
  }

  push(record: InspectorRecord): void {
    const second = Math.floor(Date.parse(record.timestamp) / 1000);
    const current = Math.floor(Date.now() / 1000);
    if (second > current - 300 && second <= current) {
      const index = second % 300;
      let b = this.buckets.get(index);
      if (!b || b.second !== second) {
        b = { second, requests: 0, fixes: 0, samples: 0, total: 0 };
        this.buckets.set(index, b);
      }
      b.requests++;
      b.fixes += record.sanitizations.length;
      const ms = record.firstOutputMs;
      if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) {
        b.samples++;
        b.total += ms;
      }
    }
    this.records.push(structuredClone(record));
    if (this.records.length > this.capacity) this.records.shift();
    this.notify(record);
  }

  // Refresh a pending handoff in place. It is still the same billable request.
  unconfirmed(id: string): InspectorRecord | undefined {
    const record = this.records.find(r => r.id === id);
    if (record?.continuity?.state !== "handoff") return;
    record.continuity.state = "unconfirmed";
    this.notify(record);
    return structuredClone(record);
  }

  private notify(record: InspectorRecord): void {
    for (const listener of this.listeners) {
      try { listener(structuredClone(record)); } catch { /* A subscriber cannot disrupt request completion. */ }
    }
  }

  list(): InspectorRecord[] { return structuredClone(this.records); }
  clear(): void { this.records.length = 0; this.buckets.clear(); }

  subscribe(listener: (record: InspectorRecord) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
}

export function summarizeGenAIRequest(body: GenAIRequestBody): {
  imageCount: number; mimes: string[]; turnCount: number; toolCount: number;
} {
  const turns = body.contents ?? [];
  const parts = [
    ...turns.flatMap(turn => turn.parts),
    ...(body.systemInstruction ?? body.system_instruction)?.parts ?? [],
  ];
  const images = parts.flatMap(part => [
    ...part.inlineData ? [part.inlineData] : [],
    ...(part.functionResponse?.parts ?? []).flatMap(attachment => attachment.inlineData ?? []),
  ]);
  const mimes = [...new Set(images.map(({ mimeType }) =>
    /^[-\w.+]{1,64}\/[-\w.+]{1,64}$/.test(mimeType) ? mimeType : "application/octet-stream",
  ))].slice(0, 16);
  return {
    imageCount: images.length,
    mimes,
    turnCount: turns.length,
    toolCount: (body.tools ?? []).reduce((total, tool) => total + (tool.functionDeclarations?.length ?? 0), 0),
  };
}
