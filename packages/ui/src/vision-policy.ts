import type { ModelCapabilityRecord, Slot, Target, Upstream } from './api/client';
import { auxiliaryRoles } from './orchestration';
import { canProbeVisionModel, nativeVisionRecord, sameVisionTarget, visionProviderAvailable } from './vision';

// Use only for a new destination. An existing slot's delivery preference is independent of the evidence.
export function nativeDefault(target: Target, upstreams: Upstream[], capabilities: ModelCapabilityRecord[]): boolean {
  return visionProviderAvailable(upstreams.find(u => u.id === target.upstreamId)) &&
    nativeVisionRecord(target, capabilities)?.supportsImages === true;
}

// Called by the single and group editors only. Opening a slot, sorting, bulk
// imports, provider edits and client startup must never schedule paid requests.
export function shouldCheckAfterSave(slot: Slot, previous: Slot | undefined,
  upstreams: Upstream[], capabilities: ModelCapabilityRecord[]): boolean {
  const target = slot.targets[0];
  if (!target || slot.supportsImages || slot.visionFallback ||
      (slot.synergy?.enabled && auxiliaryRoles(slot).some(r => r.kind === 'vision'))) return false;
  const provider = upstreams.find(u => u.id === target.upstreamId);
  if (!provider || !visionProviderAvailable(provider)) return false;
  const primary = { ...target, model: target.model || provider.defaultModel || '' };
  const old = previous?.targets[0];
  if (old && sameVisionTarget(primary, { ...old, model: old.model || provider.defaultModel || '' })) return false;
  return canProbeVisionModel(primary.model) && !nativeVisionRecord(primary, capabilities);
}
