import { SearchSection } from '../src/components/capabilities/SearchSection';
import { DispatchAdminClient } from '../src/api/client';
import { ProviderRemoval } from '../src/components/ProviderRemoval';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { LocalImportCandidate, Upstream } from '../src/api/client';
import { I18nContext } from '../src/i18n';
import { accountChoices, ImportAccounts } from '../src/components/ImportAccounts';
import { ConfigImportDialog } from '../src/components/ConfigImportDialog';
import UpstreamsVault from '../src/components/UpstreamsVault';
import { checkBatch, copyProvider } from '../src/provider-maintenance';

const provider = {
  id: 'a', name: 'A', enabled: true, enabledModels: ['m'], defaultModel: 'm', protocol: 'openai',
  baseUrl: 'https://example.test?token=secret', customHeaders: { 'X-Tenant': 'secret' },
  hasApiKey: true, apiKey: 'secret', apiKeys: ['secret'], apiKeyMasked: 'secret', importSources: ['secret'],
} as Upstream;

it('copies settings but drops private fields, source identity and credentials', () => {
  const copy = copyProvider(provider, 'B');
  expect(copy.id).not.toBe(provider.id);
  expect(copy).toMatchObject({ enabled: false, name: 'B', defaultModel: 'm', hasApiKey: false });
  expect(copy.repair).toEqual(['query', 'header:X-Tenant', 'apiKey']);
  expect(JSON.stringify(copy)).not.toContain('secret');
});

it('limits parallel checks to three and retries only failures', async () => {
  let active = 0;
  let max = 0;
  const providers = Array.from({length: 8}, (_,i) => ({ ...provider, id: String(i) }));
  const failures = await checkBatch(providers, async u => {
    max = Math.max(max, ++active);
    await Promise.resolve();
    active--;
    if (u.id === '1') throw new Error('offline');
    return u.id !== '4';
  });
  expect(max).toBe(3);
  expect(failures.sort()).toEqual(['1','4']);
  const retry = vi.fn(async () => true);
  expect(await checkBatch(providers.filter(u => failures.includes(u.id)), retry)).toEqual([]);
  expect(retry).toHaveBeenCalledTimes(2);
});

it('offers separate accounts by default and keeps explicit pools and exclusions in the plan', () => {
  const candidates = ['a', 'b', 'c'].map(sourceId => ({
    sourceId, name: sourceId, protocol: 'openai', baseUrl: provider.baseUrl, fingerprint: sourceId,
    poolTargets: sourceId !== 'a' ? [{id:'source:a', name:'A'}] : [], apiKeyMasked: '••••',
  } as LocalImportCandidate));
  const selected = new Set(['a','b']);
  expect(accountChoices(candidates, selected, {}).map(c => c.action)).toEqual(['separate', 'separate', 'skip']);
  const pools = {b: 'source:a'};
  expect(accountChoices(candidates, selected, pools)[1]).toEqual({
    sourceId: 'b', fingerprint: 'b', poolId: 'source:a', action: 'pool',
  });
  const html = renderToStaticMarkup(h(I18nContext.Provider, {value:'en'},
    h(ImportAccounts, { candidates, selected, pools, update: vi.fn() })));
  expect(html).toContain('Pool with');
  expect(html).not.toContain('secret');
});

it('shows a bilingual import review with removed providers and incomplete fields', () => {
  const preview = {
    revision: 'r', upstreams: {added: [], replaced: [], deleted:[{name:'Old', id:'old'}]},
    slots: {added: [], replaced: [], deleted:[]}, previousDefaultSlotId: 'old', defaultSlotId: 'new',
    pending: [{ name:'A', id:'a', missing:['apiKey', 'query', 'header:X-Tenant'] }],
  };
  for (const value of ['zh','en'] as const) {
    const html = renderToStaticMarkup(h(I18nContext.Provider, {value},
      h(ConfigImportDialog, { preview, close: vi.fn(), apply: vi.fn() })));
    expect(html).toContain('Old (old)');
    expect(html).toContain('X-Tenant');
    expect(html).toContain(value === 'zh' ? '地址查询参数' : 'URL query');
  }
});

it('only includes active providers in bulk actions, and differentiates repair and verification', () => {
  const noop = vi.fn();
  const html = renderToStaticMarkup(h(I18nContext.Provider, {value:'en'}, h(UpstreamsVault, {
    startAdding: false, onAddingStarted: noop, save: noop, saveNetwork: noop, sidecars: {}, fetchModels: noop, verifyProvider: noop,
    routes: { version:1, slots:[], defaultSlotId:'' },
    upstreams: [provider, {...provider, id:'b', enabled:false, repair:['query']},
      {...provider, id:'c', enabled:false, repair:[]}],
  })));
  expect(html).toContain('Check connections (1)');
  expect(html).toContain('Live inference (1)');
  expect(html).toContain('Repair');
  expect(html).toContain('Verify &amp; enable');
});

it.each(['zh', 'en'] as const)('exposes deletion next to edit without expansion and requires a separate confirmation (%s)', value => {
  const action = vi.fn();
  const html = renderToStaticMarkup(h(I18nContext.Provider, { value }, h(UpstreamsVault, {
    startAdding: false, onAddingStarted: action, save: action, saveNetwork: action, sidecars: {}, fetchModels: action,
    routes: { version: 1, slots: [], defaultSlotId: '' }, upstreams: [provider],
  })));
  expect(html).toContain('data-provider-delete="a" aria-haspopup="dialog"');
  expect(html).toContain(value === 'zh' ? '删除供应商 · A' : 'Delete provider · A');
  expect(html).not.toContain('provider-expanded-list');
  expect(html).not.toContain('data-provider-confirm');
  expect(action).not.toHaveBeenCalled();
});

it.each(['zh', 'en'] as const)('lists blocking assignments and disables confirmation for stale or pending requests (%s)', value => {
  const confirm = vi.fn();
  const view = (overrides: Partial<Parameters<typeof ProviderRemoval>[0]>) => renderToStaticMarkup(
    h(I18nContext.Provider, { value }, h(ProviderRemoval, {
      provider, confirm, close: vi.fn(), busy: false, failed: false, stale: false, uses: [], ...overrides,
    })));
  const open = view({});
  expect(open).toContain(value === 'zh' ? '历史用量和配置备份会保留' : 'Usage history and backups will remain');
  expect(open).not.toMatch(/data-provider-confirm="a"[^>]*disabled/);
  expect(open).not.toContain('secret');
  const blocked = view({uses: [
    {kind: 'custom', slot: 'Daily', role: 'Review', model: 'fast'}, {kind: 'globalFailure'}, {kind: 'search'},
  ]});
  expect(blocked).toContain(value === 'zh' ? '模型编排 · Daily · 自定义任务 · Review · fast' : 'Models · Daily · Custom task · Review · fast');
  expect(blocked).toContain(value === 'zh' ? '全局故障备援' : 'Global failure fallback');
  expect(blocked).toContain(value === 'zh' ? 'Gemini 搜索供应商' : 'Gemini provider');
  for (const html of [blocked, view({busy: true}), view({stale: true})]) {
    expect(html).toMatch(/data-provider-confirm="a"[^>]*disabled/);
  }
  expect(view({failed: true})).toContain('role="alert"');
  expect(confirm).not.toHaveBeenCalled();
});

it('sends only the reviewed ID and revision to remove one account', async () => {
  const api = new DispatchAdminClient({ baseUrl: 'http://127.0.0.1:1', adminToken: 'fixture' });
  const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ version: 1, upstreams: [] }));
  try {
    await api.removeUpstream({...provider, removeRevision: 'version-a'});
    expect(request).toHaveBeenCalledExactlyOnceWith('http://127.0.0.1:1/admin/upstreams/remove',
      expect.objectContaining({method:'POST', body: JSON.stringify({ id:'a', revision:'version-a' })}));
  } finally { request.mockRestore(); }
});

it('permits clearing a saved Gemini search provider even when search or the account is disabled', () => {
  const noop = vi.fn();
  const html = renderToStaticMarkup(h(SearchSection, {
    zh: false, openKey: 'search', toggle: noop, eff: undefined, searchLabels: {}, unavailable: 'Unknown',
    testingSearch: false, saving: false, searchMode: 'off', setSearchMode: noop,
    upstreams: [{ ...provider, id:'old', name:'Previous', enabled:false, protocol:'google-native' },
      {...provider, id:'new', name:'Current', protocol:'google-native'}],
    geminiUpstreamId: 'old', setGeminiUpstreamId: noop, geminiModel: '', setGeminiModel: noop,
    tavilyKey: '', setTavilyKey: noop, bochaKey: '', setBochaKey: noop, braveKey: '', setBraveKey: noop,
    searchapiKey: '', setSearchapiKey: noop,
    searxngUrl: '', setSearxngUrl: noop, handleTestSearch: noop, handleSaveSidecars: noop,
  }));
  expect(html).toContain('Gemini search provider');
  expect(html).toContain('Inactive Gemini search provider · Previous');
  expect(html).toContain('Unlink');
  expect(html).not.toContain('value="">Automatic</option>');
  expect(html).toContain('Follow main model (default)');
  expect(html).not.toContain('Test search');
  expect(html).not.toContain('secret');
  expect(noop).not.toHaveBeenCalled();
});
