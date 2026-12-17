import { inheritedFallbacks } from './fallbacks';
import type { ModelCapabilityRecord, ProbeResult, Routes, Slot, Upstream } from './api/client';
import { auxiliaryRoles } from './orchestration';
import { nativeVisionRecord } from './vision';

type SkipReason = 'manual-off' | 'placeholders' | 'text-failed' | 'unavailable';
type ProbeStep = { result: ProbeResult; error?: never } | { result?: never; error: string };
export type SlotProbeReport = { text: ProbeStep; vision: ProbeStep | { skipped: SkipReason } };
export type SlotProbe = (slotId: string, multimodal: boolean) => Promise<ProbeResult>;

export function slotVisionSkip(slot: Slot | undefined, upstreams: Upstream[], capabilities: ModelCapabilityRecord[], routes?: Routes): SkipReason | undefined {
  const primary = slot?.targets[0];
  if (!slot || !primary) return 'unavailable';
  if (routes && inheritedFallbacks(slot, routes, upstreams, capabilities).vision) return;
  if (slot.visionFallback || (slot.synergy?.enabled && auxiliaryRoles(slot).some(role => role.kind === 'vision'))) return;

  const upstream = upstreams.find(u => u.id === primary.upstreamId);
  if (upstream?.sanitizer.downgradeImagesToText) return 'placeholders';
  const model = primary.model || upstream?.defaultModel || slot.slotId;
  const evidence = nativeVisionRecord({ ...primary, model }, capabilities);
  if (evidence?.imageEvidence === 'manual' && !evidence.supportsImages) return 'manual-off';
}

export async function runSlotProbe(textProbe: () => Promise<ProbeResult>, nextVision: () => (() => Promise<ProbeResult>) | SkipReason): Promise<SlotProbeReport> {
  const check = async (probe: () => Promise<ProbeResult>): Promise<ProbeStep> => {
    try {
      return { result: await probe() };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  };
  const text = await check(textProbe);
  if (!text.result?.ok) return { text, vision: { skipped: 'text-failed' } };
  const vision = nextVision();
  return { text, vision: typeof vision === 'function' ? await check(vision) : { skipped: vision } };
}
