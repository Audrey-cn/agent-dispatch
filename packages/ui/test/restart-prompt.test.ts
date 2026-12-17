import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { DispatchAdminClient } from '../src/api/client';
import { RestartPrompt } from '../src/components/RestartPrompt';
import { I18nContext } from '../src/i18n';

it.each(['zh', 'en'] as const)('provides a manual next step without an unsupported action (%s)', lang => {
  const restartAntigravity = vi.fn();
  const client = { restartAntigravity } as unknown as DispatchAdminClient;
  const html = renderToStaticMarkup(h(I18nContext.Provider, { value: lang },
    h(RestartPrompt, { client, reasons: ['direct'], manual: true, warning: 'KEEP_WARNING',
      later: vi.fn(), complete: vi.fn() })));
  expect(html).toContain('KEEP_WARNING');
  expect(html).toContain(lang === 'zh' ? '请手动重启 Antigravity' : 'Restart Antigravity manually');
  expect(html).toContain('data-restart="ack"');
  expect(html).not.toContain('confirm-restart');
  expect(restartAntigravity).not.toHaveBeenCalled();
});

it('keeps the receipt per response and out of the next save', async () => {
  const client = new DispatchAdminClient({ baseUrl: 'http://127.0.0.1', adminToken: 'fixture' });
  const routes = {version: 1 as const, defaultSlotId: '', slots: []};
  const mock = vi.fn().mockResolvedValueOnce(Response.json(routes, {
    headers: { 'x-dispatch-antigravity-changed': '1' },
  })).mockResolvedValueOnce(Response.json(routes));
  vi.stubGlobal('fetch', mock);
  try {
    const saved = await client.saveRoutes(routes);
    const unchanged = await client.saveRoutes(saved);
    expect(client.changedAntigravity(saved)).toBe(true);
    expect(client.changedAntigravity(unchanged)).toBe(false);
    expect(JSON.parse(mock.mock.calls[1]![1].body)).toEqual(routes);
  } finally { vi.unstubAllGlobals(); }
});
