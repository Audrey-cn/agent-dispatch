import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite, isMissing, jsonText } from "../config/atomic.js";
import { keysOfUpstream } from "../router/key-pool.js";
import { getAuxiliaryRoles } from "../router/group-context.js";
import type { ModelSlot, UpstreamProfile } from "../types.js";

export interface ModelCapabilityRecord {
  key: string;
  upstreamId: string;
  model: string;
  supportsImages: boolean;
  imageEvidence?: "manual" | "verified" | "rejected";
  imageEvidenceAt?: string;
  imageOnly?: true;
  supportsTools: boolean;
  supportsThinking: boolean;
  respectsThinkingBudget?: boolean;
  supportsPromptCache?: boolean;
  latencyMs?: number;
  source: "probe" | "manual";
  verifiedAt: string;
}

interface StoredCapabilityRecord extends ModelCapabilityRecord {
  imageScope?: string;
}

interface CapabilitiesFile {
  version: 1 | 2;
  records: Record<string, StoredCapabilityRecord>;
}

export function cleanModelKey(model: string): string {
  return model.replace(/\[\d+[kKmM]\]$/, "").trim();
}

export function capabilityKey(upstreamId: string, model: string): string {
  return `${upstreamId}::${cleanModelKey(model)}`;
}

export class CapabilityStore {
  private readonly filePath: string;
  private records: Record<string, StoredCapabilityRecord> = {};
  private readonly imageRevisions = new Map<string, symbol>();
  private readonly autoChecks = new Map<string, number>();

  constructor(
    dataDir: string,
    private readonly scopeKey?: string,
    private readonly getUpstream?: (id: string) => UpstreamProfile | undefined,
  ) {
    this.filePath = join(dataDir, "capabilities.json");
    this.load();
  }

  private load(): void {
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<CapabilitiesFile>;
      if (parsed && (parsed.version === 1 || parsed.version === 2) && parsed.records && typeof parsed.records === "object") {
        this.records = { ...parsed.records };
        if (parsed.version === 1) {
          for (const record of Object.values(this.records)) {
            const upstream = this.getUpstream?.(record.upstreamId);
            // Legacy records lack field provenance and account scope. Preserve a
            // manual veto, but require current evidence before authorizing images.
            if (record.source === "manual" && record.supportsImages === false) {
              record.imageEvidence = "manual";
              record.imageEvidenceAt = record.verifiedAt;
              record.imageScope = upstream && this.imageScope(upstream);
            } else {
              record.supportsImages = false;
              delete record.imageEvidence;
              delete record.imageEvidenceAt;
              delete record.imageScope;
            }
          }
          this.persist();
        }
      }
    } catch (error) {
      if (!isMissing(error)) {
        // Corrupt file is ignored safely rather than blocking gateway startup.
      }
      this.records = {};
    }
  }

  private persist(): void {
    const payload: CapabilitiesFile = { version: 2, records: this.records };
    atomicWrite(this.filePath, jsonText(payload));
  }

  list(): ModelCapabilityRecord[] {
    return Object.values(this.records).map(record => this.publicRecord(record))
      .sort((a, b) => b.verifiedAt.localeCompare(a.verifiedAt));
  }

  get(upstreamId: string, model: string): ModelCapabilityRecord | undefined {
    const record = this.records[capabilityKey(upstreamId, model)];
    return record && this.publicRecord(record);
  }

  private imageScope(upstream: UpstreamProfile): string | undefined {
    const headers = Object.entries(upstream.customHeaders ?? {}).sort(([a], [b]) => a.localeCompare(b));
    return this.scopeKey && createHmac("sha256", this.scopeKey)
      .update(JSON.stringify(["vision-v1", upstream.protocol, upstream.baseUrl, upstream.anthropicVersion,
        keysOfUpstream(upstream), headers, upstream.allowUnauthenticated === true]))
      .digest("hex");
  }

  /** Opaque local UI key. Never serialize account data or copy a probe outcome into authorization. */
  slotProbeKey(slot: ModelSlot): string | undefined {
    if (!this.scopeKey) return;
    const targets = [...slot.targets, ...(slot.visionFallback ? [slot.visionFallback] : []),
      ...getAuxiliaryRoles(slot.synergy).map(role => role.target)];
    const providers = [...new Set(targets.map(t => t.upstreamId))].map(id => this.getUpstream?.(id));
    return createHmac("sha256", this.scopeKey)
      .update(JSON.stringify(["slot-probe-v1", { ...slot, displayName: undefined, nameMode: undefined },
        providers.map(p => p && { ...p, name: undefined, enabledModels: undefined })]))
      .digest("hex");
  }

  private publicRecord(record: StoredCapabilityRecord): ModelCapabilityRecord {
    const { imageScope, imageEvidence, imageEvidenceAt, ...publicFields } = record;
    const upstream = this.getUpstream?.(record.upstreamId);
    const current = !this.getUpstream || (upstream && imageScope === this.imageScope(upstream));
    return current && imageEvidence
      ? { ...publicFields, imageEvidence, imageEvidenceAt }
      : { ...publicFields, supportsImages: false };
  }

  private imageRecord(upstream: UpstreamProfile, model: string): StoredCapabilityRecord | undefined {
    const evidence = this.records[capabilityKey(upstream.id, model)];
    if (!this.scopeKey || !evidence?.imageEvidence || evidence.imageScope !== this.imageScope(upstream)) return;
    return evidence;
  }

  imageCapability(upstream: UpstreamProfile, model: string): boolean | undefined {
    return this.imageRecord(upstream, model)?.supportsImages;
  }

  // Bound repeated saves and overlapping windows, including failed or inconclusive checks.
  // Explicit retests are independent. Never persist this cache or any credential.
  reserveAutoCheck(upstream: UpstreamProfile, model: string): boolean {
    const scope = this.imageScope(upstream);
    if (!scope || this.imageRecord(upstream, model)) return false;
    const key = scope + ":" + capabilityKey(upstream.id, model);
    const now = Date.now();
    for (const [id, expires] of this.autoChecks) if (now >= expires) this.autoChecks.delete(id);
    if (this.autoChecks.has(key) || this.autoChecks.size >= 256) return false;
    this.autoChecks.set(key, now + 10 * 60_000);
    return true;
  }

  positiveImageEvidence(upstream: UpstreamProfile, model: string) {
    const record = this.imageRecord(upstream, model);
    return record?.supportsImages && (record.imageEvidence === "manual" || record.imageEvidence === "verified")
      ? record.imageEvidence : undefined;
  }

  /** Capture the evidence revision when an adapter sends an image to the effective credential. */
  observeImagePost(upstream: UpstreamProfile, model: string) {
    const imageScope = this.imageScope(upstream);
    if (!imageScope) return;
    const cleanModel = cleanModelKey(model);
    const key = capabilityKey(upstream.id, cleanModel);
    const revision = this.imageRevisions.get(key);
    const currentUpstream = () => {
      const current = this.getUpstream?.(upstream.id);
      return current?.enabled && upstream.apiKey === (keysOfUpstream(current)[0] ?? "") &&
        this.imageScope(current) === imageScope && this.imageRevisions.get(key) === revision ? current : undefined;
    };
    if (!currentUpstream()) return;
    return {
      currentUpstream,
      reject: () => {
        if (!currentUpstream()) return false;
        const existing = this.records[key];
        const sameScope = existing?.imageScope === imageScope;
        if (sameScope && (existing?.imageEvidence === "rejected" ||
            (existing?.imageEvidence === "manual" && !existing.supportsImages))) return false;
        const now = new Date().toISOString();
        this.records[key] = {
          key, upstreamId: upstream.id, model: cleanModel,
          supportsTools: false, supportsThinking: false, source: "probe", verifiedAt: now,
          ...existing, imageOnly: existing ? existing.imageOnly : true,
          supportsImages: false, imageEvidence: "rejected", imageScope, imageEvidenceAt: now,
        };
        try {
          this.persist();
        } catch {
          if (existing) this.records[key] = existing;
          else delete this.records[key];
          return false;
        }
        this.imageRevisions.set(key, Symbol());
        return true;
      },
    };
  }

  /**
   * Persist live probe result. If the user manually overrode capability flags earlier,
   * preserve their manual flags while refreshing latency, cache, budget, and timestamp.
   */
  recordProbe(input: {
    upstreamId: string;
    model: string;
    /** Supply an upstream only after a visual challenge was answered on its first effective key. */
    verifiedImageUpstream?: UpstreamProfile;
    imageOnly?: boolean;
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
    const imageScope = input.verifiedImageUpstream && this.imageScope(input.verifiedImageUpstream);
    const hasCurrentManualImages = existing?.imageEvidence === "manual" && existing.imageScope === imageScope;
    const verifiedImages = !hasCurrentManualImages && !!input.verifiedImageUpstream;
    const hasManualProfile = existing?.source === "manual" && !existing.imageOnly;
    const next: StoredCapabilityRecord = {
      ...existing,
      key,
      upstreamId: input.upstreamId,
      model: cleanModel,
      supportsImages: existing?.supportsImages ?? false,
      supportsTools: input.imageOnly ? existing?.supportsTools ?? false
        : hasManualProfile ? existing.supportsTools : input.supportsTools,
      supportsThinking: input.imageOnly ? existing?.supportsThinking ?? false
        : hasManualProfile ? existing.supportsThinking : input.supportsThinking,
      ...(verifiedImages
        ? { supportsImages: true, imageEvidence: "verified", imageScope, imageEvidenceAt: now } : {}),
      ...(!input.imageOnly && input.respectsThinkingBudget !== undefined ? { respectsThinkingBudget: input.respectsThinkingBudget } : {}),
      ...(!input.imageOnly && input.supportsPromptCache !== undefined ? { supportsPromptCache: input.supportsPromptCache } : {}),
      ...(!input.imageOnly && input.latencyMs !== undefined ? { latencyMs: input.latencyMs } : {}),
      imageOnly: input.imageOnly && (!existing || existing.imageOnly) ? true : undefined,
      source: existing?.source ?? "probe",
      verifiedAt: input.imageOnly ? existing?.verifiedAt ?? now : now,
    };
    this.records[key] = next;
    this.persist();
    if (verifiedImages) this.imageRevisions.set(key, Symbol());
    return this.publicRecord(next);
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
    const upstream = this.getUpstream?.(input.upstreamId);
    const now = new Date().toISOString();
    const hasNonImageOverride = input.supportsTools !== undefined || input.supportsThinking !== undefined;
    const next: StoredCapabilityRecord = {
      ...existing,
      key,
      upstreamId: input.upstreamId,
      model: cleanModel,
      supportsImages: input.supportsImages ?? existing?.supportsImages ?? false,
      ...(input.supportsImages !== undefined
        ? { imageEvidence: "manual", imageScope: upstream && this.imageScope(upstream), imageEvidenceAt: now } : {}),
      imageOnly: hasNonImageOverride ? undefined : existing ? existing.imageOnly : input.supportsImages === undefined ? undefined : true,
      supportsTools: input.supportsTools ?? existing?.supportsTools ?? true,
      supportsThinking: input.supportsThinking ?? existing?.supportsThinking ?? false,
      source: "manual",
      verifiedAt: now,
    };
    this.records[key] = next;
    this.persist();
    if (input.supportsImages !== undefined) this.imageRevisions.set(key, Symbol());
    return this.publicRecord(next);
  }
}
