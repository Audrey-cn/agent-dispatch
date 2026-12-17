import { imagePatch, missingRoute, routingPatch } from '../src/components/capabilities/sidecarDraft';
import { RoutingSection } from '../src/components/capabilities/RoutingSection';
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
