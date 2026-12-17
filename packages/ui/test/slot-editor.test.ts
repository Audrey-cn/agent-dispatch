import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { slotNameForModel, editedSlotName } from '../../core/src/router/slot-name';
import type { ModelCapabilityRecord, Routes, Slot, Upstream } from '../src/api/client';
import { RouteWorkbench } from '../src/components/RouteWorkbench';
import { SlotThinking, thinkingLabel, toggleEffort } from '../src/components/SlotThinking';
import { SlotFallbackMode, changeFallbackMode, fallbackMode, sameDestination } from '../src/components/SlotFallbackMode';
import { inheritedFallbacks, prefersNative } from '../src/fallbacks';
import { VisionFallbackEditor } from '../src/components/VisionFallbackEditor';
import { I18nContext } from '../src/i18n';
import { asGroupDraft } from '../src/orchestration';
import { slotVisionSkip } from '../src/slot-probe';
import type { ProbeSummary } from '../src/probe-summary';

const primary = { upstreamId: 'p', model: 'text' };
const reader = { upstreamId: 'q', model: 'reader' };
const backup = { upstreamId: 'q', model: 'alternative' };
const slot: Slot = {
  slotId: 'public-id', displayName: 'text', maxTokens: 32000, maxOutputTokens: 4000,
  supportsImages: false, targets: [primary],
};
const routes: Routes = { version: 1, defaultSlotId: slot.slotId, slots: [slot], fallbacks: { vision: reader, failure: backup } };
const upstreams = ['p','q'].map(id => ({
  id, enabled: true, name: id.toUpperCase(), hasApiKey: true, baseUrl: 'https://' + id + '.example',
  sanitizer: { downgradeImagesToText: false },
} as Upstream));
const verified = { ...reader, supportsImages: true, imageEvidence: 'verified' } as ModelCapabilityRecord;
const manualOff = { ...primary, supportsImages: false, imageEvidence: 'manual' } as ModelCapabilityRecord;
const noop = vi.fn();

function show(item: Slot, summary?: ProbeSummary, capabilities = [verified]) {
  return renderToStaticMarkup(h(I18nContext.Provider, { value: 'zh' }, h(RouteWorkbench, {
    routes: { ...routes, slots: [item] }, upstreams, capabilities, records: [], testing: false,
    test: summary && { slotId: item.slotId, summary, report: { text: { error: 'sensitive' }, vision: { skipped: 'text-failed' } } },
    selectedSlot: item.slotId, create: noop, choose: noop, selectSlot: noop, inspect: noop,
    edit: noop, remove: noop, reorder: noop, run: noop, setDefault: noop, probeGroup: noop,
  })));
}

it('follows the model on automatic slots and groups, preserving even a custom name matching a model', () => {
  const group: Slot = { ...slot, kind: 'orchestrator', displayName: 'Orchestrator · text' };
  expect(slotNameForModel(group, 'text', 'new').displayName).toBe('Orchestrator · new');
  expect(slotNameForModel(slot, 'text', 'new').displayName).toBe('new');
  const same = { ...slot, ...editedSlotName('text') };
  expect(slotNameForModel(same, 'text', 'new')).toEqual({ displayName: 'text', nameMode: 'custom' });
  const reset = { ...same, ...editedSlotName('  ') };
  expect(slotNameForModel(reset, 'text', 'new')).toEqual({ displayName: 'new', nameMode: undefined });
  expect(slotNameForModel({ ...slot, displayName: 'Legacy' }, 'text', 'new').displayName).toBe('Legacy');
});

it('keeps individual fallback policies in advanced settings and group shortcuts on the card', () => {
  const local = { ...slot, visionFallback: reader, targets: [primary, backup] };
  const off = { ...slot, inheritVision: false, inheritFailure: false };
  for (const item of [slot, local, off]) {
    const html = show(item);
    expect(html).not.toMatch(/data-edit-(image|backup)|全局代读|故障备援/);
    expect(html).toMatch(/data-edit-thinking[^>]*>.*?>未开启</);
  }
  const group = asGroupDraft(off);
  expect(group).not.toHaveProperty('inheritVision');
  expect(group).not.toHaveProperty('inheritFailure');
  expect(show(group)).toContain('data-edit-image');
  expect(show(group)).toContain('data-edit-backup');
  expect(show(group)).not.toContain('全局');
});

it('uses one policy per role, including ambiguous legacy combinations and fully cleared overrides', () => {
  const old = { ...slot, targets: [primary, backup], visionFallback: reader, inheritVision: true, inheritFailure: true };
  expect(inheritedFallbacks(old, routes, upstreams, [verified])).toEqual({});
  for (const role of ['vision','failure'] as const) {
    expect(fallbackMode(old, role)).toBe('local');
    const off = changeFallbackMode(old, role, 'off');
    expect(fallbackMode(off, role)).toBe('off');
    expect(inheritedFallbacks(off, routes, upstreams, [verified])).toEqual({});
    const global = changeFallbackMode(off, role, 'global');
    expect(fallbackMode(global, role)).toBe('global');
    expect(fallbackMode(global, role === 'vision' ? 'failure' : 'vision')).toBe('local');
    expect(inheritedFallbacks(global, routes, upstreams, [verified])).toEqual({[role]: routes.fallbacks![role]});
    const custom = changeFallbackMode(global, role, 'local');
    expect(inheritedFallbacks(custom, routes, upstreams, [verified])).toEqual({});
    expect(custom.targets[0]).toBe(primary);
  }
  expect(old.targets).toEqual([primary, backup]);
});

it('does not treat an alias of a primary as a usable backup', () => {
  const alias = {...upstreams[0]!, id:'different-id', baseUrl: upstreams[0]!.baseUrl+'/'};
  const aliasTarget = { model: primary.model+'@effort-high', upstreamId: alias.id };
  expect(sameDestination(primary, aliasTarget, [...upstreams, alias], slot.slotId)).toBe(true);
  expect(sameDestination(primary, backup, upstreams, slot.slotId)).toBe(false);
});

it('opens the requested detail only, using real configured effort tiers including imported variants', () => {
  const custom = { effort: 'xhigh' as const, label: 'Deep', thinkingBudget: 12000 };
  const active = toggleEffort({ ...slot, effortVariants: [custom] }, 'low');
  expect(active.effortVariants).toEqual([{ effort: 'low' }, custom]);
  expect(toggleEffort(active, 'low').effortVariants).toEqual([custom]);
  expect(thinkingLabel(active, false)).toBe('2 levels');
  expect(show(active)).toContain('>2 档<');
  const render = (initialFocus: boolean) => renderToStaticMarkup(h(SlotThinking, {
    slot: active, model: primary.model, onChange: noop, initialFocus,
  }));
  expect(render(false)).not.toMatch(/data-slot-thinking[^>]*open/);
  expect(render(true)).toMatch(/data-slot-thinking[^>]*open/);
  expect(render(true)).toContain('data-effort="xhigh" aria-pressed="true"');
});

it('distinguishes global availability from preference and offers the matching shortcut only in global mode', () => {
  const view = (role: 'vision'|'failure', mode: 'global'|'local'|'off', configured?: typeof reader, active?: typeof reader) =>
    renderToStaticMarkup(h(SlotFallbackMode, { role, mode, configured, active, slot, upstreams, zh: true, onChange: noop, onConfigure: noop }));
  for (const role of ['vision','failure'] as const) {
    const selected = routes.fallbacks![role]!;
    const html = view(role, 'global', selected, selected);
    expect(html).toContain('Q · ' + selected.model);
    expect(html).toContain('data-inherited-'+role);
    expect(html).not.toContain('checkbox');
    expect(html).toContain('value="global" selected');
    const missing = view(role, 'global');
    expect(missing).toContain('全局未配置，未生效');
    expect(missing).toContain('data-open-fallback="'+role+'"');
    expect(view(role, 'global', selected)).toContain('无法使用');
    expect(view(role, 'global', primary)).toContain('与主模型相同');
    for (const mode of ['local','off'] as const) {
      expect(view(role, mode, selected)).not.toMatch(/data-open-fallback|data-inherited|全局未配置/);
    }
  }
  expect(slotVisionSkip(slot, upstreams, [manualOff,verified], routes)).toBeUndefined();
  expect(slotVisionSkip({ ...slot, inheritVision: false }, upstreams, [manualOff,verified], routes)).toBe('manual-off');
});

it('keeps native vision first and never offers a reader as an alternative to a working native model', () => {
  const capabilities = [verified, { ...verified, ...primary }];
  const native = { ...slot, supportsImages: true };
  for (const mode of ['global','local','off'] as const) {
    const item = mode === 'local' ? { ...native, visionFallback: reader } : changeFallbackMode(native,'vision',mode);
    const active = inheritedFallbacks(item, routes, upstreams, capabilities).vision;
    const prefer = prefersNative(item, upstreams, capabilities);
    expect(prefer).toBe(true);
    expect(active).toEqual(mode === 'global' ? reader : undefined);
    const picture = renderToStaticMarkup(h(VisionFallbackEditor, {
      primary, upstreams, routes, capabilities, nativeEnabled: true, zh: true,
      single: { mode, active, prefersNative: prefer }, onChange: noop, value: item.visionFallback,
    }));
    expect(picture).toContain('优先原生识图');
    expect(picture).not.toMatch(/data-vision-advanced|data-inherit-vision|data-native-vision|data-vision-recommend|data-vision-toggle/);
    if (mode === 'off') expect(picture).not.toMatch(/多调用 1 次|拒收图片后代读/);
    else expect(picture).toContain('多调用 1 次');
  }
  expect(prefersNative({ ...native, visionFallback: reader }, upstreams, [])).toBe(false);
  expect(prefersNative(native, upstreams, [manualOff])).toBe(false);
});

it('preserves an explicit legacy veto and never recommends cross-provider use in global or off mode', () => {
  for (const mode of ['global','off'] as const) {
    const onProbeVision = vi.fn();
    const markup = renderToStaticMarkup(h(VisionFallbackEditor, {
      primary, upstreams, routes, capabilities: [manualOff,verified], nativeEnabled: false, zh: false,
      single: {mode, prefersNative: false}, onChange: noop, onProbeVision, onUseNative: noop,
    }));
    expect(markup).toContain('Manually turned off');
    expect(markup).not.toMatch(/data-vision-probe-primary|data-vision-probe-relay|data-vision-recommend|data-vision-provider/);
    expect(onProbeVision).not.toHaveBeenCalled();
  }
});

it('keeps a one-line probe action and does not expose replies until explicitly requested', () => {
  const success = show(slot, { at: 1234, text: 'ok', image: 'native' });
  expect(success).toContain('data-probe-label="true">图文通过</span>');
  expect(success).toContain('点击复测');
  expect(success).not.toMatch(/sensitive|data-inline-probe|data-probe-label[^>]*>[^<]*<small/);
  const failure = show(slot, { at: 1234, text: 'ok', image: 'error' });
  expect(failure).toContain('>文字通过 · 识图失败</span>');
});

it('distinguishes a successful synthetic image check from regular image delivery', () => {
  const verifiedPrimary = { ...verified, ...primary };
  const markup = show(slot, { at: 1234, text: 'ok', image: 'native' }, [verifiedPrimary, verified]);
  expect(markup).not.toContain('data-edit-image');
  expect(markup).toContain('日常图片接收单独控制');
  expect(markup).toContain('>图文通过<');
  expect(markup).not.toContain('全局代读');
});

it('suggests only client tiers backed by explicit budget evidence and prioritizes saved choices', () => {
  const enabled = { ...slot, supportsThinking: true };
  const profile: ModelCapabilityRecord = { ...verified, ...primary, source: 'probe', supportsThinking: true, respectsThinkingBudget: true };
  expect(show(enabled, undefined, [profile])).toContain('>默认 · 可配 4 档<');
  expect(show(enabled, undefined, [profile])).toContain('不代表供应商原生档位');
  expect(thinkingLabel(enabled, true, { ...profile, respectsThinkingBudget: false })).toBe('默认 · 可配 2 档');
  expect(thinkingLabel(enabled, true, { ...profile, respectsThinkingBudget: undefined })).toBe('模型默认');
  expect(thinkingLabel(enabled, true, { ...profile, source: 'manual' })).toBe('模型默认');
  expect(thinkingLabel(enabled, true, { ...profile, imageOnly: true })).toBe('模型默认');
  expect(thinkingLabel({ ...enabled, effortVariants: [{ effort: 'high' }] }, true, profile)).toBe('1 档');
  expect(thinkingLabel(slot, true, profile)).toBe('未开启');
});
