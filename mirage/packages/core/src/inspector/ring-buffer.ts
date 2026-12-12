import type { GenAIRequestBody, InspectorRecord } from "../types.js";

export class InspectorRingBuffer {
  private readonly records: InspectorRecord[] = [];
  private readonly listeners = new Set<(record: InspectorRecord) => void>();
  private readonly capacity: number;

  constructor(capacity = 100) {
    this.capacity = Math.min(100, Math.max(1, Math.floor(capacity) || 100));
  }

  push(record: InspectorRecord): void {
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
  clear(): void { this.records.length = 0; }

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
