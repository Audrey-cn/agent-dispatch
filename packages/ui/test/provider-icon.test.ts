import { readFileSync } from 'node:fs';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { Slot, Upstream } from '../src/api/client';
import { ProviderIcon, providerBrand } from '../src/components/ProviderIcon';
import { RouteWorkbench } from '../src/components/RouteWorkbench';
import { PROVIDER_PRESETS } from '../src/presets';

it('has offline artwork for every preset with a known endpoint', () => {
  const cssUrl = new URL('../src/components/provider-icon.css', import.meta.url);
  const css = readFileSync(cssUrl, 'utf8');
  const artwork = new Set<string>();
  const rule = /data-provider-brand="([\w-]+)"\]\s*\{\s*--provider-\w+:\s*url\(['"]([^'"]+)['"]\)/g;
  for (const [, brand, file] of css.matchAll(rule)) {
    expect(file).toMatch(/^\.\/(agent|provider)-icons\/[\w-]+\.svg$/);
    const svg = readFileSync(new URL(file!, cssUrl), 'utf8');
    expect(svg).not.toMatch(/<script|<image|<foreignObject|href\s*=|\son\w+\s*=/i);
    artwork.add(brand!);
  }
  for (const { baseUrl, id } of PROVIDER_PRESETS) {
    if (baseUrl) expect(artwork, id).toContain(providerBrand(baseUrl));
  }
  expect(artwork).toContain(providerBrand('https://apihub.agnes-ai.com/v1'));
});

it('uses exact service hosts independently of protocol, display name and base path', () => {
  expect(providerBrand('https://API.DeepSeek.com./anthropic')).toBe('deepseek');
  expect(providerBrand('https://ark.cn-beijing.volces.com/api/v3')).toBe('volcengine');
  expect(providerBrand('https://token-plan-cn.xiaomimimo.com/v1')).toBe('mimo');
  for (const baseUrl of [
    '', 'invalid', 'file://api.openai.com/', 'https://api.openai.com.evil.test',
    'https://api.deepseek.com@relay.test', 'https://relay.test/api.openai.com',
    'https://ark.cn-beijing.volces.com.relay.test', 'http://localhost:11435',
  ]) expect(providerBrand(baseUrl)).toBeUndefined();
  const provider = { name: '  relay OpenAI', protocol: 'openai', baseUrl: 'https://relay.test' };
  const html = renderToStaticMarkup(h(ProviderIcon, { provider }));
  expect(html).toContain('>R</span>');
  expect(html).not.toContain('data-provider-brand');
  expect(html).not.toContain('relay.test');
});

it('follows the primary provider on single slots and preserves group symbols', () => {
  const noop = vi.fn();
  const mimo = { upstreamId: 'a', model: 'model-a' };
  const gemini = { upstreamId: 'b', model: 'model-b' };
  const slot: Slot = {
    slotId: 'single', displayName: 'Custom label', maxTokens: 65536, maxOutputTokens: 8192,
    supportsImages: true, targets: [mimo, gemini],
  };
  const upstreams = [
    { id: 'a', name: 'A', baseUrl: 'https://api.xiaomimimo.com/v1', enabled: true },
    { id: 'b', name: 'B', baseUrl: 'https://generativelanguage.googleapis.com', enabled: true },
  ] as Upstream[];
  const render = (selected: Slot) => renderToStaticMarkup(h(RouteWorkbench, {
    routes: { version: 1, defaultSlotId: selected.slotId, slots: [selected] },
    create: noop, upstreams, records: [], testing: false, selectedSlot: selected.slotId,
    selectSlot: noop, inspect: noop, edit: noop, remove: noop, reorder: noop, run: noop,
    choose: noop, setDefault: noop, probeGroup: noop,
  }));
  expect(render(slot)).toContain('data-provider-brand="mimo"');
  expect(render({ ...slot, targets: [gemini, mimo] })).toContain('data-provider-brand="gemini"');
  const group = render({ ...slot, kind: 'orchestrator' });
  expect(group).toContain('data-slot-icon="group"');
  expect(group).not.toContain('data-provider-brand');
});
