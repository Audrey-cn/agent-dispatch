import { nativeFirst, resolveDefaults } from '../../core/src/router/fallbacks';
import type { ModelCapabilityRecord, Routes, Slot, Upstream } from './api/client';
import { providerReady } from './onboarding';
import { nativeVisionRecord } from './vision';

export function prefersNative(slot: Slot, upstreams: Upstream[], capabilities: ModelCapabilityRecord[]) {
  const target = slot.targets[0];
  const provider = target && upstreams.find(u => u.id === target.upstreamId);
  if (!target || !provider?.enabled || provider.sanitizer.downgradeImagesToText) return false;
  const model = target.model || provider.defaultModel || slot.slotId;
  return nativeFirst(slot, nativeVisionRecord({ ...target, model }, capabilities)?.supportsImages);
}

export function inheritedFallbacks(slot: Slot, routes: Routes, upstreams: Upstream[], capabilities: ModelCapabilityRecord[]) {
  return resolveDefaults(slot, routes.fallbacks, target => {
    const provider = upstreams.find(u => u.id === target.upstreamId);
    if (!provider || !providerReady(provider)) return;
    const model = target.model || provider.defaultModel || slot.slotId;
    const profile = nativeVisionRecord({ ...target, model }, capabilities);
    return { endpoint: provider.baseUrl, model, images: profile?.supportsImages,
      verified: profile?.imageEvidence === 'verified' && profile.supportsImages,
      omitsImages: provider.sanitizer.downgradeImagesToText };
  });
}
