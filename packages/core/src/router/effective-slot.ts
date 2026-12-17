import type { CapabilityStore } from "../inspector/capabilities.js";
import type { ModelSlot, RoutesConfig, UpstreamProfile } from "../types.js";
import { nativeFirst, resolveDefaults, type Fallbacks } from "./fallbacks.js";
import { parseModelEffort } from "../sanitizer/effort.js";
import { keysOfUpstream } from "./key-pool.js";

export function inheritedTargets(slot: ModelSlot, routes: RoutesConfig,
  getUpstream: (id: string) => UpstreamProfile | undefined, capabilities: CapabilityStore) {
  return resolveDefaults(slot, routes.fallbacks, target => {
    const upstream = getUpstream(target.upstreamId);
    if (!upstream?.enabled || upstream.repair || (!keysOfUpstream(upstream).length && !upstream.allowUnauthenticated)) return;
    const model = target.model || upstream.defaultModel || slot.slotId;
    return { endpoint: upstream.baseUrl, model, images: capabilities.imageCapability(upstream, model),
      verified: capabilities.positiveImageEvidence(upstream, model) === "verified",
      omitsImages: upstream.sanitizer.downgradeImagesToText };
  });
}

// Tests and model catalogs must reflect image handling, but never use a global
// rescue model to make a failed primary test look successful.
export function withVisionDefault(slot: ModelSlot, routes: RoutesConfig,
  getUpstream: (id: string) => UpstreamProfile | undefined, capabilities: CapabilityStore,
  { vision }: Fallbacks = inheritedTargets(slot, routes, getUpstream, capabilities)): ModelSlot {
  const primary = slot.targets[0];
  const provider = primary && getUpstream(primary.upstreamId);
  if (primary && provider?.enabled && !provider.sanitizer.downgradeImagesToText &&
      nativeFirst(slot, capabilities.imageCapability(provider,
        parseModelEffort(primary.model || provider.defaultModel || slot.slotId).slotId))) {
    return slot.visionFallback ? { ...slot, visionFallback: undefined } : slot;
  }
  return vision ? { ...slot, visionFallback: vision } : slot;
}
