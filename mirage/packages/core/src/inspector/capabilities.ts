import { readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite, isMissing, jsonText } from "../config/atomic.js";

export interface ModelCapabilityRecord {
  key: string;
  upstreamId: string;
  model: string;
  supportsImages: boolean;
  supportsTools: boolean;
  supportsThinking: boolean;
  respectsThinkingBudget?: boolean;
  supportsPromptCache?: boolean;
  latencyMs?: number;
  source: "probe" | "manual";
  verifiedAt: string;
}

interface CapabilitiesFile {
  version: 1;
  records: Record<string, ModelCapabilityRecord>;
}

export function cleanModelKey(model: string): string {
  return model.replace(/\[\d+[kKmM]\]$/, "").trim();
}

export function capabilityKey(upstreamId: string, model: string): string {
  return `${upstreamId}::${cleanModelKey(model)}`;
}

export class CapabilityStore {
  private readonly filePath: string;
  private records: Record<string, ModelCapabilityRecord> = {};

  constructor(dataDir: string) {
    this.filePath = join(dataDir, "capabilities.json");
    this.load();
  }

  private load(): void {
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<CapabilitiesFile>;
      if (parsed && parsed.version === 1 && parsed.records && typeof parsed.records === "object") {
        this.records = { ...parsed.records };
      }
    } catch (error) {
      if (!isMissing(error)) {
        // Corrupt file is ignored safely rather than blocking gateway startup.
      }
      this.records = {};
    }
  }

  private persist(): void {
    const payload: CapabilitiesFile = { version: 1, records: this.records };
    atomicWrite(this.filePath, jsonText(payload));
  }

  list(): ModelCapabilityRecord[] {
    return Object.values(this.records).sort((a, b) => b.verifiedAt.localeCompare(a.verifiedAt));
  }

  get(upstreamId: string, model: string): ModelCapabilityRecord | undefined {
    return this.records[capabilityKey(upstreamId, model)];
  }

  /**
   * Persist live probe result. If the user manually overrode capability flags earlier,
   * preserve their manual flags while refreshing latency, cache, budget, and timestamp.
   */
  recordProbe(input: {
    upstreamId: string;
    model: string;
    supportsImages: boolean;
    supportsTools: boolean;
    supportsThinking: boolean;
    respectsThinkingBudget?: boolean;
    supportsPromptCache?: boolean;
    latencyMs?: number;
  }): ModelCapabilityRecord {
    const cleanModel = cleanModelKey(input.model);
    const key = capabilityKey(input.upstreamId, cleanModel);
    const existing = this.records[key];
    const now = new Date().toISOString();
    const next: ModelCapabilityRecord = existing?.source === "manual"
      ? {
          ...existing,
          supportsTools: input.supportsTools,
          ...(input.respectsThinkingBudget !== undefined ? { respectsThinkingBudget: input.respectsThinkingBudget } : {}),
          ...(input.supportsPromptCache !== undefined ? { supportsPromptCache: input.supportsPromptCache } : {}),
          ...(input.latencyMs !== undefined ? { latencyMs: input.latencyMs } : {}),
          verifiedAt: now,
        }
      : {
          key,
          upstreamId: input.upstreamId,
          model: cleanModel,
          supportsImages: input.supportsImages,
          supportsTools: input.supportsTools,
          supportsThinking: input.supportsThinking,
          ...(input.respectsThinkingBudget !== undefined ? { respectsThinkingBudget: input.respectsThinkingBudget } : {}),
          ...(input.supportsPromptCache !== undefined ? { supportsPromptCache: input.supportsPromptCache } : {}),
          ...(input.latencyMs !== undefined ? { latencyMs: input.latencyMs } : {}),
          source: "probe",
          verifiedAt: now,
        };
    this.records[key] = next;
    this.persist();
    return next;
  }

  /** Explicit user override from UI; future automatic probes will not revert these flags. */
  setManualOverride(input: {
    upstreamId: string;
    model: string;
    supportsImages?: boolean;
    supportsTools?: boolean;
    supportsThinking?: boolean;
  }): ModelCapabilityRecord {
    const cleanModel = cleanModelKey(input.model);
    const key = capabilityKey(input.upstreamId, cleanModel);
    const existing = this.records[key];
    const next: ModelCapabilityRecord = {
      key,
      upstreamId: input.upstreamId,
      model: cleanModel,
      supportsImages: input.supportsImages ?? existing?.supportsImages ?? false,
      supportsTools: input.supportsTools ?? existing?.supportsTools ?? true,
      supportsThinking: input.supportsThinking ?? existing?.supportsThinking ?? false,
      ...(existing?.respectsThinkingBudget !== undefined ? { respectsThinkingBudget: existing.respectsThinkingBudget } : {}),
      ...(existing?.supportsPromptCache !== undefined ? { supportsPromptCache: existing.supportsPromptCache } : {}),
      ...(existing?.latencyMs !== undefined ? { latencyMs: existing.latencyMs } : {}),
      source: "manual",
      verifiedAt: new Date().toISOString(),
    };
    this.records[key] = next;
    this.persist();
    return next;
  }
}
