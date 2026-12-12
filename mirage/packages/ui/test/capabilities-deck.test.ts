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
  onTestSearch: vi.fn(),
  onFetchModels: vi.fn(),
  onProbeSlot: vi.fn(),
  onGoUpstreams: vi.fn(),
};

it.each(['zh', 'en'] as const)('exposes six keyboard triggers and independent actions (%s)', lang => {
  const markup = renderToStaticMarkup(
    h(I18nContext.Provider, {value: lang}, h(CapabilitiesDeck, props)),
  );
  expect(markup.match(/<button [^>]*aria-expanded="false"/g)).toHaveLength(6);
  expect(markup.match(/<button [^>]*class="secondary-button"/g)).toHaveLength(2);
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
