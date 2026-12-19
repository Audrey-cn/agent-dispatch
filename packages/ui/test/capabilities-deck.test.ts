import { imagePatch, missingRoute, routingPatch } from '../src/components/capabilities/sidecarDraft';
import { RoutingSection } from '../src/components/capabilities/RoutingSection';
import { GuardSection } from '../src/components/capabilities/GuardSection';
import { guardDraft, withGuardDraft } from '../src/components/capabilities/shared';
import type { Upstream } from '../src/api/client';

import { createElement as h, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import CapabilitiesDeck from '../src/components/CapabilitiesDeck';
import { I18nContext } from '../src/i18n';

const props: ComponentProps<typeof CapabilitiesDeck> = {
  state: null,
  routes: { version: 1, slots: [], defaultSlotId: '' },
  upstreams: [],
  capabilities: [],
  onRetry: vi.fn(),
  onError: vi.fn(),
  onSaveSidecars: vi.fn(),
  onSaveUpstreams: vi.fn(),
  saveNetwork: vi.fn(),
  onSaveRoutes: vi.fn(),
  onTestSearch: vi.fn(),
  onFetchModels: vi.fn(),
  onProbeSlot: vi.fn(),
  onGoUpstreams: vi.fn(),
};

it.each(['zh', 'en'] as const)('exposes seven keyboard triggers and independent actions (%s)', lang => {
  const markup = renderToStaticMarkup(
    h(I18nContext.Provider, {value: lang}, h(CapabilitiesDeck, props)),
  );
  expect(markup.match(/<button [^>]*aria-expanded="false"/g)).toHaveLength(7);
  expect(markup).toContain('id="cap-fallbacks-toggle"');
  expect(markup.indexOf('id="cap-fallbacks-toggle"')).toBeLessThan(markup.indexOf('id="cap-search-toggle"'));
  expect(markup.match(/<button [^>]*class="secondary-button"/g)).toHaveLength(1);
  expect(markup).toContain('id="image-tools"');
  expect(markup).not.toContain('role="button"');
  expect(markup).toContain(lang === 'zh' ? '状态未知' : 'Status unavailable');
  expect(markup).toContain(lang === 'zh' ? '无启用的供应商' : 'No enabled providers');
});

it('excludes fully disabled guards and reports mixed network modes', () => {
  const provider = {
    id: 'main', name: 'Main', protocol: 'openai' as const, enabled: true,
    baseUrl: 'https://example.com', apiKeyMasked: '', hasApiKey: false,
    sanitizer: {
      sanitizeSchema: true, extractInlineThinkTags: true, normalizeRoleSequence: true,
      adaptiveStreamOptions: true, downgradeImagesToText: false, salvageMalformedToolJson: true,
    },
  };
  const markup = renderToStaticMarkup(
    h(I18nContext.Provider, {value: 'en'}, h(CapabilitiesDeck, {
      ...props,
      upstreams: [
        provider,
        { ...provider, id: 'off', networkMode: 'direct', maxThoughtChars: 0, streamIdleTimeoutMs: 0 },
        { ...provider, id: 'disabled', enabled: false },
      ],
    })),
  );
  expect(markup).toContain('Guarding 1 / 2');
  expect(markup).toContain('Auto 1 · Direct 1');
});

it('keeps adaptive waits when changing only a reasoning limit and preserves explicit zero and millisecond values', () => {
  const upstream = { id: 'main', ttfbTimeoutMs: 48000 } as Upstream;
  const automatic = withGuardDraft(upstream, { ...guardDraft(upstream), maxThoughtChars: 14000 });
  expect(automatic).toEqual({ ...upstream, maxThoughtChars: 14000 });
  for (const streamIdleTimeoutMs of [0, 35000, 61625]) {
    const manual = { ...upstream, streamIdleTimeoutMs };
    expect(withGuardDraft(manual, guardDraft(manual))).toEqual(manual);
    expect(withGuardDraft(manual, { streamIdleTimeoutSec: undefined })).toEqual(upstream);
    expect(withGuardDraft(manual, {}, true)).toEqual({ ...upstream, thoughtPolicy: 'responsive' });
  }
});

it.each([true, false])('distinguishes automatic waits and fixed limits in the guard form (zh=%s)', zh => {
  const provider = { id:'main', name:'Provider', baseUrl:'https://example.com', defaultModel:'standard' } as Upstream;
  const input = {
    zh, openKey:'guard', guardedCount:2, guardDrafts:{},
    enabledUpstreams:[provider, { ...provider, id:'fixed', streamIdleTimeoutMs: 60000 }],
  } as ComponentProps<typeof GuardSection>;
  const html = renderToStaticMarkup(h(GuardSection, input));
  expect(html).toContain(zh ? '继续等待同一请求' : 'the same request');
  expect(html).toContain(zh ? '探测不延长' : 'Probes keep their original limits');
  expect(html).toContain('placeholder="60–120"');
  expect(html).toContain('placeholder="30–90"');
  expect(html.match(/value="60"/g)).toHaveLength(1);
  expect(html).not.toContain('continuation or tool correction');
});

it('clamps and clears manual first-chunk timeout overrides in guard drafts', () => {
  const base = { id: 'relay', name: 'Relay' } as Upstream;
  expect(withGuardDraft(base, { ttfbTimeoutSec: 90 })).toEqual({ ...base, ttfbTimeoutMs: 90_000 });
  expect(withGuardDraft(base, { ttfbTimeoutSec: 9999 })).toEqual({ ...base, ttfbTimeoutMs: 600_000 });
  expect(withGuardDraft(base, { ttfbTimeoutSec: 1 })).toEqual({ ...base, ttfbTimeoutMs: 5_000 });
  expect(withGuardDraft({ ...base, ttfbTimeoutMs: 90_000 }, { ttfbTimeoutSec: undefined })).toEqual(base);
});

it('isolates image saves and routing saves, explicitly clearing obsolete model pins', () => {
  const draft = { mode:'custom', upstreamId:'one', model:'  ' };
  const off = { mode:'off', upstreamId:'two', model:'old' };
  const cleared = { mode:'off', upstreamId:'', model:'' };
  expect(imagePatch({ ...off, mode:'auto' })).toEqual({ version:1, image:{ ...cleared, mode:'auto' } });
  expect(imagePatch(draft)).toEqual({ version:1, image:{ ...draft, model:'' } });
  expect(routingPatch(draft, off, off)).toEqual({
    version:1, fast:{ ...draft, model:'' }, subagents:{browser:cleared, research:cleared},
  });
});

it('requires an available target before a separate helper route can be activated', () => {
  const provider = { id:'one', enabled:true, hasApiKey:true } as Upstream;
  const draft = { mode:'custom', upstreamId:'one', model:'' };
  expect(missingRoute(draft, [provider])).toBe(true);
  expect(missingRoute(draft, [{ ...provider, defaultModel:'default' }])).toBe(false);
  expect(missingRoute({ ...draft, model:'manual' }, [{ ...provider, hasApiKey:false }])).toBe(true);
  expect(missingRoute({ ...draft, mode:'off' }, [])).toBe(false);
});

it('shows three independent switches and hides selectors until one is enabled', () => {
  const input = {
    zh: true, openKey: 'fast', browserMode: 'off', fastMode:'off', researchMode:'off',
    browserUpstreamId:'', browserModel:'', enabledUpstreams:[], upstreams:[], capabilities:[],
    eff: {}, routes:props.routes,
  } as ComponentProps<typeof RoutingSection>;
  const closed = renderToStaticMarkup(h(RoutingSection, input));
  expect(closed.match(/role="switch"/g)).toHaveLength(3);
  expect(closed).not.toContain('<select');
  const legacy = renderToStaticMarkup(h(RoutingSection, { ...input, browserUpstreamId:'inactive' }));
  expect(legacy).toContain('解除关联');
  expect(legacy).toContain('inactive');
  const open = renderToStaticMarkup(h(RoutingSection, { ...input, changed:true, fastMode:'custom' }));
  expect(open).toContain('data-provider="fast"');
  expect(open).not.toContain('data-provider="browser"');
  expect(open).toContain('取消');
  expect(open).toMatch(/未保存|Unsaved/);
  expect(open).toMatch(/class="primary-button" disabled/);
});
