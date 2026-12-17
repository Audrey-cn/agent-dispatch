import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { DispatchAdminClient } from '../src/api/client';
import type { ModelCapabilityRecord, RecordEntry, Routes, Upstream } from '../src/api/client';
import { diagnoseRecord, requestResult } from '../src/components/inspector/analyze';
import { ImageDeliveryDetails } from '../src/components/inspector/ImageDeliveryDetails';
import { VisionFallbackEditor } from '../src/components/VisionFallbackEditor';
import { I18nContext } from '../src/i18n';
import {
  describeVisionProbe, nativeVisionRecord, recommendVisionRelay, suggestVisionProbe, visionEvidenceLabel,
  visionProbeOutcome, visionTargetIssue,
} from '../src/vision';

const routes: Routes = { version: 1, defaultSlotId: '', slots: [] };
const visionProvider = {
  id: 'vision', name: 'Image Provider', enabled: true, hasApiKey: true,
  baseUrl: 'https://vision.example', defaultModel: 'vision-test',
  sanitizer: { downgradeImagesToText: false },
} as Upstream;
const placeholder = {
  ...visionProvider, id: 'placeholder', name: 'Placeholder Provider',
  sanitizer: { ...visionProvider.sanitizer, downgradeImagesToText: true },
};
const target = { upstreamId: visionProvider.id, model: 'vision-test' };
const primary = { upstreamId: visionProvider.id, model: 'text-test' };
const visionProfile = {
  ...target, source: 'probe', supportsImages: true, imageEvidence: 'verified',
} as ModelCapabilityRecord;

function pictureSettings(props: Partial<Parameters<typeof VisionFallbackEditor>[0]> = {}) {
  return renderToStaticMarkup(h(VisionFallbackEditor, {
    primary, nativeEnabled: false, upstreams: [visionProvider, placeholder], routes,
    capabilities: [], zh: false, onChange: vi.fn(), ...props,
  }));
}

it('asks the user to select both relay settings and disables providers that drop images', () => {
  const markup = pictureSettings({
    value: { ...target, model: '' },
    issue: visionTargetIssue({ ...target, model: '' }, [visionProvider], [], false),
  });
  expect(markup).toContain('Choose a provider and vision model.');
  expect(markup).toMatch(/<option value="placeholder" disabled="">Placeholder Provider \(image placeholders\)/);
  expect(markup).toContain('value="" selected="">Choose a model');
  expect(markup).toContain('The request stops if the relay fails.');
  expect(visionTargetIssue(target, [visionProvider], [], false)).toBeUndefined();
});

it('shows both testing and verified relay options when native vision has only a preset or legacy flag', () => {
  const onProbeVision = vi.fn();
  const selectedPrimary = { ...primary, model: 'claude-sonnet-4-5' };
  const markup = pictureSettings({
    primary: selectedPrimary, nativeEnabled: true, capabilities: [visionProfile], onProbeVision,
  });
  expect(markup).not.toContain('Primary model receives images');
  expect(markup).toContain('Preset support, unverified');
  expect(markup).toContain('data-vision-recommend');
  expect(markup).toContain('data-vision-choose');
  expect(markup).toContain('Test primary model');
  expect(onProbeVision).not.toHaveBeenCalled();

  const verifiedPrimary = { ...visionProfile, ...selectedPrimary };
  expect(pictureSettings({ primary: selectedPrimary, nativeEnabled: true, capabilities: [verifiedPrimary] }))
    .toContain('Primary model receives images');
  expect(pictureSettings({ primary: selectedPrimary, capabilities: [verifiedPrimary], onUseNative: vi.fn() }))
    .toContain('Use primary model for images');
  expect(visionEvidenceLabel(primary.model, visionProfile, false)).toBe('Verified');
  expect(visionEvidenceLabel(primary.model, { ...visionProfile, imageEvidence: 'manual' }, false))
    .toBe('Manually confirmed');
});

it('offers only verified or manually confirmed usable routes and discloses cross-provider delivery', () => {
  const alternate = { ...visionProvider, id: 'other', name: 'Alternate' };
  const disabled = { ...visionProvider, id: 'disabled', enabled: false };
  const otherProfile = { ...visionProfile, upstreamId: alternate.id };
  const upstreams = [visionProvider, alternate, placeholder, disabled];
  const capabilities = [
    { ...visionProfile, upstreamId: placeholder.id },
    { ...visionProfile, upstreamId: disabled.id },
    { ...visionProfile, imageEvidence: undefined },
    otherProfile,
  ];
  expect(recommendVisionRelay(primary, upstreams, capabilities.slice(0, 3))).toBeUndefined();
  expect(recommendVisionRelay(primary, upstreams, [...capabilities, { ...visionProfile, imageEvidence: 'manual' }]))
    .toEqual(target);
  const onChange = vi.fn();
  const markup = pictureSettings({ upstreams, capabilities, onChange });
  expect(markup).toContain('Alternate / vision-test');
  expect(markup).toContain('Different provider');
  expect(markup).toContain('usually add one call');
  expect(markup).toContain('Use recommended relay');
  expect(markup).not.toContain('data-vision-recipient');
  expect(onChange).not.toHaveBeenCalled();
});

it('keeps the same relay when equally qualified models are verified in either order or retested', () => {
  const first = { ...visionProfile, model: 'relay-z' };
  const second = { ...visionProfile, model: 'relay-a' };
  const slot = {
    slotId: 'earlier', displayName: 'Earlier', maxTokens: 1000, maxOutputTokens: 200,
    supportsImages: true, targets: [{ upstreamId: first.upstreamId, model: `${first.model}[64k]` }, second],
  };
  const earlierFirst = { ...routes, slots: [slot, { ...slot, slotId: 'later', targets: [second] }] };
  const orderByRecency = (firstTime: string, secondTime: string) => [
    { ...first, verifiedAt: firstTime }, { ...second, verifiedAt: secondTime },
  ].sort((a, b) => b.verifiedAt.localeCompare(a.verifiedAt));
  const expected = { upstreamId: first.upstreamId, model: first.model };

  expect(recommendVisionRelay(primary, [visionProvider], orderByRecency('1', '2'), earlierFirst)).toEqual(expected);
  expect(recommendVisionRelay(primary, [visionProvider], orderByRecency('3', '2'), earlierFirst)).toEqual(expected);
  expect(recommendVisionRelay(primary, [visionProvider], [first, second], {
    ...earlierFirst, slots: [...earlierFirst.slots].reverse(),
  })).toEqual({ upstreamId: second.upstreamId, model: second.model });
  expect(pictureSettings({ routes: earlierFirst, capabilities: [second, first] }))
    .toContain('Image Provider / relay-z');
});

it('ranks configured relay targets and supplier settings before stable identifiers', () => {
  const primaryProvider = { ...visionProvider, defaultModel: 'relay-default', enabledModels: ['relay-enabled'] };
  const slot = {
    slotId: 'fixture', displayName: 'Fixture', maxTokens: 1000, maxOutputTokens: 200,
    supportsImages: false, targets: [primary], visionFallback: { ...target, model: 'relay-configured' },
    synergy: { enabled: true, auxiliaryRoles: [
      { id: 'executor', kind: 'executor' as const, target: { ...target, model: 'relay-a' } },
      { id: 'reader', kind: 'vision' as const, target: { ...target, model: 'relay-auxiliary' } },
    ] },
  };
  const profiles = ['relay-a', 'relay-enabled', 'relay-default', 'relay-auxiliary', 'relay-configured']
    .map(model => ({ ...visionProfile, model }));
  const configured = { ...routes, slots: [slot] };
  const model = (records: ModelCapabilityRecord[]) =>
    recommendVisionRelay(primary, [primaryProvider], records, configured)?.model;
  expect(model(profiles)).toBe('relay-configured');
  expect(model(profiles.slice(0, -1))).toBe('relay-auxiliary');
  expect(model(profiles.slice(0, -2))).toBe('relay-default');
  expect(model(profiles.slice(0, -3))).toBe('relay-enabled');
  expect(recommendVisionRelay(primary, [primaryProvider], profiles.slice(0, -1), {
    ...routes, slots: [{ ...slot, synergy: { ...slot.synergy, enabled: false } }],
  })?.model).toBe('relay-default');

  const otherA = { ...visionProvider, id: 'other-a' };
  const otherZ = { ...visionProvider, id: 'other-z' };
  const otherRecords = [
    { ...visionProfile, upstreamId: otherZ.id, model: 'relay-a' },
    { ...visionProfile, upstreamId: otherA.id, model: 'relay-z' },
    { ...visionProfile, upstreamId: otherA.id, model: 'relay-b' },
  ];
  const expected = { upstreamId: otherA.id, model: 'relay-b' };
  expect(recommendVisionRelay(primary, [otherZ, otherA], otherRecords)).toEqual(expected);
  expect(recommendVisionRelay(primary, [otherA, otherZ], [...otherRecords].reverse())).toEqual(expected);
});

it('limits recommendations to available chat models with positive evidence for their own provider', () => {
  const other = { ...visionProvider, id: 'other' };
  const noKey = { ...visionProvider, id: 'no-key', hasApiKey: false };
  const eligible = { ...visionProfile, model: 'text-reader' };
  const unavailable = [
    { ...visionProfile, model: `${primary.model}[64k]` },
    { ...visionProfile, model: 'gemini-2.5-flash-image-preview' },
    { ...visionProfile, imageEvidence: 'rejected' as const },
    { ...visionProfile, imageEvidence: 'manual' as const, supportsImages: false },
    { ...eligible, upstreamId: other.id, imageEvidence: undefined },
    { ...eligible, upstreamId: noKey.id },
    { ...eligible, upstreamId: placeholder.id },
  ];
  const upstreams = [visionProvider, other, noKey, placeholder];
  expect(recommendVisionRelay(primary, upstreams, unavailable)).toBeUndefined();
  expect(recommendVisionRelay(primary, upstreams, [
    ...unavailable, { ...visionProfile, model: 'a-reader', imageEvidence: 'manual' }, eligible,
  ])).toEqual({ upstreamId: eligible.upstreamId, model: eligible.model });
});

it('shows an existing relay without offering to replace it', () => {
  const markup = pictureSettings({ value: target, nativeEnabled: true, capabilities: [visionProfile, { ...visionProfile, ...primary }] });
  expect(markup).toContain('Receives images · Image Provider / vision-test');
  expect(markup).toContain('Turn off image relay');
  expect(markup).not.toContain('data-vision-recommend');
  expect(markup).not.toMatch(/<details[^>]*open[^>]*data-vision-advanced/);
  expect(pictureSettings()).toContain('data-vision-choose');
});

it('allows explicit retesting of a rejected primary and respects a manual off setting', () => {
  const onProbeVision = vi.fn();
  const rejected = { ...visionProfile, ...primary, supportsImages: false, imageEvidence: 'rejected' } as const;
  const options = { nativeEnabled: true, capabilities: [rejected, visionProfile], onProbeVision };
  const markup = pictureSettings(options);
  expect(markup).toContain('Model rejected images');
  expect(markup).toContain('Retest primary model');
  expect(markup).toContain('Use recommended relay');
  expect(markup).not.toContain('Primary model receives images');
  expect(visionTargetIssue(primary, [visionProvider], [rejected], false)).toContain('no native vision support');

  const manuallyOff = pictureSettings({ ...options, nativeOverride: false });
  expect(manuallyOff).toContain('Manually turned off');
  expect(manuallyOff).not.toContain('data-vision-probe-primary');
  expect(manuallyOff).toContain('Use recommended relay');
});

it('offers a single named synthetic-image test and ranks eligible configured targets', () => {
  const otherProvider = { ...visionProvider, id: 'other', defaultModel: 'gpt-4o' };
  const otherProviders = [
    { ...otherProvider, id: 'disabled', enabled: false },
    { ...otherProvider, id: 'no-key', hasApiKey: false },
    { ...placeholder, defaultModel: 'gpt-4o' }, otherProvider,
  ];
  const expected = { upstreamId: primary.upstreamId, model: 'gemini-2.5-pro' };
  const withTargets: Routes = { ...routes, slots: [{
    slotId: 'fixture', displayName: 'Fixture', maxTokens: 1000, maxOutputTokens: 200, supportsImages: false,
    targets: [primary, { ...primary, model: 'gemini-2.5-flash-image-preview' }, expected],
  }] };
  const available = [visionProvider, ...otherProviders];
  expect(suggestVisionProbe(primary, available, withTargets, [])).toEqual(expected);
  const rejected = { ...visionProfile, ...expected, imageEvidence: 'rejected', supportsImages: false } as const;
  const off = { ...visionProfile, ...target, imageEvidence: 'manual', supportsImages: false } as const;
  expect(suggestVisionProbe(primary, available, withTargets, [rejected, off]))
    .toEqual({ upstreamId: otherProvider.id, model: otherProvider.defaultModel });
  expect(suggestVisionProbe(primary, available.slice(0, -1), withTargets, [rejected, off])).toBeUndefined();

  const onProbeVision = vi.fn();
  const markup = pictureSettings({ routes: withTargets, upstreams: available, onProbeVision });
  expect(markup).toContain('Image Provider / gemini-2.5-pro');
  expect(markup).toContain('Charges may apply');
  expect(markup).toContain('data-vision-choose');
  expect(markup.match(/data-vision-probe-relay/g)).toHaveLength(1);
  expect(markup).not.toContain('data-vision-recommend');
  expect(onProbeVision).not.toHaveBeenCalled();
});

it('requires a native-verification result from the direct test', () => {
  const response = { ok: true, visionDirect: true, totalMs: 1, attempts: [], capabilities: {
    visionAccepted: true, toolCallSupported: false, thinkingDetected: false,
  } };
  expect(visionProbeOutcome(response)).toBe('inconclusive');
  expect(visionProbeOutcome({ ...response, ok: false })).toBe('failed');
  expect(visionProbeOutcome({ ...response, capabilities: { ...response.capabilities, visionStatus: 'relayed_verified' } }))
    .toBe('inconclusive');
  expect(visionProbeOutcome({ ...response, visionDirect: false, capabilities: { ...response.capabilities, visionStatus: 'native_verified' } }))
    .toBe('inconclusive');
  expect(visionProbeOutcome({ ...response, capabilities: { ...response.capabilities, visionStatus: 'native_verified' } }))
    .toBe('verified');
});

it('recognizes scoped native evidence only and distinguishes a relay from a native probe', () => {
  const imported = { ...target, source: 'probe', supportsImages: true } as ModelCapabilityRecord;
  expect(nativeVisionRecord(target, [imported])).toBeUndefined();
  expect(nativeVisionRecord(target, [{ ...imported, imageEvidence: 'verified' }])?.supportsImages).toBe(true);
  expect(describeVisionProbe('relayed_verified', false)).toBe('Vision relay verified');
  expect(describeVisionProbe(undefined, false)).toBe('Vision not tested');
});

it('renders image metadata but leaves unavailable call and charge figures unknown', () => {
  const record = {
    imageCount: 2,
    sanitizations: [
      { rule: 'image_delivery', detail: 'private summary', delivery: {
        upstreamId: 'vision', model: 'reader', role: 'vision', sent: 1, omitted: 1,
      } },
      { rule: 'vision_relayed', detail: 'private description', cached: true, count: 1 },
      { rule: 'history_images_pruned', detail: 'private summary', count: 1 },
    ],
  } satisfies Partial<RecordEntry>;
  const markup = renderToStaticMarkup(h(I18nContext.Provider, { value: 'en' },
    h(ImageDeliveryDetails, { record: record as RecordEntry })));
  expect(markup).toContain('Images received');
  expect(markup).toContain('vision / reader');
  expect(markup).toContain('Images sent');
  expect(markup).toContain('Reused cached descriptions');
  expect(markup).toContain('Historical images outside the retention limit');
  expect(markup).toContain('Unknown call costs');
  expect(markup).not.toContain('private');
});


it('sends text-only probes by default and sends an image only when requested', async () => {
  const requests: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)));
    return Response.json({ ok: true });
  }));
  try {
    const admin = new DispatchAdminClient({ baseUrl: 'https://gateway.example', adminToken: 'fake-token' });
    await admin.probe('slot');
    await admin.probe('slot', true);
    expect(requests).toEqual([
      { slotId: 'slot', multimodal: false },
      { slotId: 'slot', multimodal: true },
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('shows zero images sent to the text model and excludes skipped calls', () => {
  const billingCall = {
    slotId: 'slot', keyAlias: 'example', backup: false, elapsedMs: 1,
    upstreamId: 'vision', upstreamName: 'Vision Provider', model: 'reader', role: 'vision',
  };
  const record = {
    imageCount: 1,
    billing: [
      billingCall,
      { ...billingCall, skipped: 'pool' },
      { ...billingCall, upstreamId: 'primary', upstreamName: 'Text Provider', model: 'writer', role: 'primary' },
    ],
    sanitizations: [
      { rule: 'image_delivery', detail: '', delivery: {
        upstreamId: 'vision', model: 'reader', role: 'vision', sent: 1, omitted: 0,
      } },
      { rule: 'image_delivery', detail: '', delivery: {
        upstreamId: 'primary', model: 'writer', role: 'primary', sent: 0, omitted: 0,
      } },
    ],
  } satisfies Partial<RecordEntry>;
  const details = renderToStaticMarkup(h(I18nContext.Provider, { value: 'en' },
    h(ImageDeliveryDetails, { record: record as RecordEntry })));
  expect(details).toMatch(/Upstream calls.*2<\/p>/);
  expect(details).toMatch(/Text Provider \/ writer<\/strong><br\/>Images sent.*0/);
});

it('separates local image policy, failed relay and malformed provider tool attachments in request details', () => {
  const entry = (statusCode: number, rule?: string, errorMessage?: string) => ({
    statusCode, errorMessage, sanitizations: rule ? [{ rule, detail: 'private detail' }] : [],
  }) as RecordEntry;
  const local = entry(400, 'image_blocked');
  expect(requestResult(local, 'zh').label).toContain('本地');
  expect(diagnoseRecord(local, 'zh')?.advice).toContain('图片代读');
  expect(diagnoseRecord(entry(503, 'vision_relay_failed'), 'zh')?.title).toContain('图片代读');
  const malformed = entry(400, undefined, 'Invalid JSON payload. Unknown name "text" at contents[38].parts[1].function_response.parts[0]');
  expect(diagnoseRecord(malformed, 'zh')?.title).toContain('工具附件');
  expect(diagnoseRecord(entry(400, undefined, 'unknown model'), 'zh')?.title).toContain('上游拒绝请求参数');
  expect(diagnoseRecord(entry(400, 'image_route_skipped'), 'zh')?.title).toContain('上游拒绝请求参数');
});
