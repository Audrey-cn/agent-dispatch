import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { Sanitizer, Upstream } from '../src/api/client';
import { AGNES_MODEL, isTrialEndpoint, newProviderDraft, trialMode } from '../src/agnes-trial';
import { AgnesTrial } from '../src/components/AgnesTrial';
import UpstreamsVault from '../src/components/UpstreamsVault';
import { I18nContext } from '../src/i18n';

const defaults: Sanitizer = {
  sanitizeSchema: true, extractInlineThinkTags: true, normalizeRoleSequence: true,
  adaptiveStreamOptions: true, downgradeImagesToText: false, salvageMalformedToolJson: true,
  preserveReasoningContent: 'auto',
};

function renderVault(lang: 'zh' | 'en', upstreams: Upstream[]) {
  const action = vi.fn();
  const html = renderToStaticMarkup(h(I18nContext.Provider, { value: lang }, h(UpstreamsVault, {
    startAdding: false, onAddingStarted: action, save: action, onSaveRoutes: action,
    fetchModels: action, verifyProvider: action, upstreams,
    routes: { version: 1, slots: [], defaultSlotId: '' },
  })));
  expect(action).not.toHaveBeenCalled();
  return html;
}

it.each(['zh', 'en'] as const)('offers a trial on the empty providers page in %s', lang => {
  const html = renderVault(lang, []);
  expect(html).toContain(lang === 'zh' ? '免费 API 试用' : 'Free API trial');
  expect(html).toContain(lang === 'zh' ? '填入配置' : 'Fill in settings');
  expect(html).toContain(lang === 'zh' ? '获取 API Key' : 'Get API key');
  expect(html).toContain('agnes-3.0-flash');
  expect(html).toContain('default');
  expect(html).toContain(lang === 'zh' ? 'Agent Plan 另计' : 'Agent Plan is billed separately');
  expect(html).toContain(lang === 'zh' ? '试用价和限流可能变化' : 'Trial pricing and rate limits may change');
  const provider = newProviderDraft([], defaults, true);
  expect(renderVault(lang, [provider])).not.toContain('agnes-trial');
});

it.each(['ready', 'filled', 'edited'] as const)('keeps only the public, isolated links in %s mode', mode => {
  const fill = vi.fn();
  const html = renderToStaticMarkup(h(I18nContext.Provider, { value: 'en' }, h(AgnesTrial, { mode, fill })));
  expect(html.match(/<a href="[^"]+" target="_blank" rel="noopener noreferrer"/g)).toEqual([
    '<a href="https://platform.agnes-ai.com/" target="_blank" rel="noopener noreferrer"',
    '<a href="https://agnes-ai.com/en/docs/pricing" target="_blank" rel="noopener noreferrer"',
  ]);
  if (mode === 'filled') {
    expect(html).toContain('Paste your key and save');
    expect(html).not.toContain('<button');
  } else {
    expect(html.includes('disabled=""')).toBe(mode === 'edited');
  }
  expect(fill).not.toHaveBeenCalled();
});

it('preselects one model in a fresh account without reading or overwriting an existing key', () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100);
  try {
    const existing = Object.freeze({
      id: 'upstream-100',
      get apiKey() { throw new Error('credential access'); },
    });
    const draft = newProviderDraft([existing], defaults, true);
    expect(draft).toMatchObject({
      id: 'upstream-101', name: 'Agnes AI', protocol: 'openai',
      baseUrl: 'https://apihub.agnes-ai.com/v1', enabledModels: ['agnes-3.0-flash'],
      apiKey: '', apiKeyMasked: '', hasApiKey: false,
    });
    expect(draft.apiKeys).toBeUndefined();
    expect(draft.sanitizer).not.toBe(defaults);
    expect(trialMode(draft, draft, { [AGNES_MODEL]: '' }, false)).toBe('filled');
    expect(trialMode(draft, draft, {}, false)).toBe('edited');
  } finally {
    clock.mockRestore();
  }
});

it('limits filling to an untouched new draft, never an edit, duplicate, key or pending selection', () => {
  const blank = newProviderDraft([], defaults);
  expect(blank.name).toBe('');
  expect(blank.baseUrl).toBe('');
  expect(blank.enabledModels).toBeUndefined();
  expect(trialMode(blank, blank, {}, false)).toBe('ready');
  expect(trialMode(blank, null, {}, false)).toBeNull();
  expect(trialMode(null, blank, {}, false)).toBeNull();
  expect(trialMode(blank, blank, {}, true)).toBe('edited');
  expect(trialMode(blank, blank, { manual: '' }, false)).toBe('edited');
  expect(trialMode({ ...blank, name: 'Working' }, blank, {}, false)).toBe('edited');
  const edited = Object.defineProperty({ ...blank }, 'apiKey', {
    get() { throw new Error('credential access'); },
  });
  expect(trialMode(edited, blank, {}, false)).toBe('edited');
});

it('disassociates the trial model from changed addresses, protocols and lookalikes', () => {
  const draft = newProviderDraft([], defaults, true);
  const selected = { [AGNES_MODEL]: '' };
  expect(isTrialEndpoint(draft)).toBe(true);
  // Manually selecting the same endpoint is not a shortcut activation.
  expect(trialMode(draft, newProviderDraft([], defaults), selected, false)).toBe('edited');
  for (const next of [
    { ...draft, protocol: 'openai-responses' as const },
    { ...draft, baseUrl: 'https://apihub.agnes-ai.com.example.test/v1' },
    { ...draft, baseUrl: 'https://api.example.test/v1' },
  ]) {
    expect(isTrialEndpoint(next)).toBe(false);
    expect(trialMode(next, draft, selected, false)).toBe('edited');
  }
});
