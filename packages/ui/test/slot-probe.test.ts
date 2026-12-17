import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { ModelCapabilityRecord, ProbeResult, Slot, Upstream } from '../src/api/client';
import { AttachmentsSection } from '../src/components/capabilities/AttachmentsSection';
import { I18nContext } from '../src/i18n';
import { runSlotProbe, slotVisionSkip } from '../src/slot-probe';

const target = { upstreamId: 'fixture', model: 'reader' };
const slot: Slot = {
  slotId: 'fixture', displayName: 'Fixture', maxTokens: 100, maxOutputTokens: 20, supportsImages: false,
  targets: [target],
};
const placeholder = { id: 'fixture', sanitizer: { downgradeImagesToText: true } } as Upstream;
const manualOff = { ...target, supportsImages: false, imageEvidence: 'manual' } as ModelCapabilityRecord;
const rejected = { ...manualOff, imageEvidence: 'rejected' } as const;
const text: ProbeResult = {
  ok: true, totalMs: 24, attempts: [], replyPreview: 'text reply',
  capabilities: { visionAccepted: false, toolCallSupported: true, thinkingDetected: true },
};

it('runs text first, checks the latest image eligibility, and keeps a separate image error', async () => {
  const order: string[] = [];
  const image = vi.fn(async () => { order.push('image'); throw new Error('image error'); });
  let eligibility = 'old';
  expect(await runSlotProbe(async () => {
    order.push('text');
    eligibility = 'latest';
    return text;
  }, () => { order.push(eligibility); return image; })).toEqual({
    text: { result: text }, vision: { error: 'image error' },
  });
  expect(order).toEqual(['text', 'latest', 'image']);
  expect(image).toHaveBeenCalledOnce();
});

it('skips the image call after a failed or thrown text check', async () => {
  const plan = vi.fn();
  const failed = { ...text, ok: false };
  expect(await runSlotProbe(async () => failed, plan)).toEqual({
    text: { result: failed }, vision: { skipped: 'text-failed' },
  });
  expect(await runSlotProbe(async () => { throw new Error('text error'); }, plan)).toEqual({
    text: { error: 'text error' }, vision: { skipped: 'text-failed' },
  });
  expect(plan).not.toHaveBeenCalled();
});

it('skips explicit image blocking and allows retesting a rejection or a configured visual role', () => {
  expect(slotVisionSkip(slot, [], [manualOff])).toBe('manual-off');
  expect(slotVisionSkip(slot, [placeholder], [])).toBe('placeholders');
  expect(slotVisionSkip(slot, [], [rejected])).toBeUndefined();
  expect(slotVisionSkip({ ...slot, visionFallback: target }, [placeholder], [manualOff])).toBeUndefined();
  expect(slotVisionSkip({ ...slot, synergy: { enabled: true, auxiliaryRoles: [
    { id: 'vision', kind: 'vision', target },
  ] } }, [placeholder], [manualOff])).toBeUndefined();
});

it('shows the cost near the one-click test and displays two separate results', () => {
  const handleProbeSlot = vi.fn();
  const markup = renderToStaticMarkup(createElement(I18nContext.Provider, { value: 'en' },
    createElement(AttachmentsSection, {
      zh: false, openKey: 'attachments', toggle: vi.fn(), capabilities: [],
      probeableSlots: [slot], probeSlotId: slot.slotId, probingSlot: false, setProbeSelection: vi.fn(),
      handleProbeSlot, report: { text: { result: text }, vision: { skipped: 'manual-off' } },
    }),
  ));
  expect(markup).toContain('Charges may apply');
  expect(markup).toContain('Text test');
  expect(markup).toContain('Image test');
  expect(markup).toContain('text reply');
  expect(markup).toContain('Tool calls');
  expect(markup).toContain('Thinking chain');
  expect(markup).toContain('Native vision is manually disabled');
  expect(markup.match(/<select/g)).toHaveLength(1);
  expect(handleProbeSlot).not.toHaveBeenCalled();
});
