import { createElement as h, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import type { AgentInfo, Takeover } from '../src/api/client';
import { I18nContext, type Lang } from '../src/i18n';
import { AgentAccess, batchTargets } from '../src/components/AgentAccess';
import * as list from '../src/components/AgentList';

const base: AgentInfo = { id: 'claude', name: 'Claude', kind: 'cli', actions: ['takeover'], files: [], detected: true, state: 'off' };
const missing: AgentInfo = { ...base, id: 'gemini', name: 'Gemini CLI', detected: false, actions: [], issue: 'missing' };
const added: AgentInfo = { ...base, id: 'zcode', name: 'ZCode', detected: false, state: 'added', actions: ['restore'] };
const render = (node: ReactNode, lang: Lang) => renderToStaticMarkup(h(I18nContext.Provider, { value: lang }, node));
const directory = (clients: AgentInfo[], lang: Lang, filter = '', sandbox = false) => render(h(list.AgentList, {
  clients, filter, sandbox, loading: false, failed: false, restart: false, clear: vi.fn(), manual: vi.fn(),
  row: (a, pin) => h('div', { key: a.id, 'data-client-id': a.id }, a.name, pin),
}), lang);
const clientIds = (html: string) => Array.from(html.matchAll(/data-client-id="([^"]+)"/g), m => m[1]);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('groups each family within its setup section without changing batch order or pinning siblings', () => {
  const detected = (id: AgentInfo['id']): AgentInfo => ({ ...base, id, name: id });
  const manual = (id: AgentInfo['id']): AgentInfo => ({ ...detected(id), defaultCapable: false, actions: ['add'] });
  const clients: AgentInfo[] = [
    detected('antigravity'), base, detected('codex'), detected('gemini'), detected('pi'),
    detected('claude-desktop'), detected('copilot'), detected('omp'), manual('workbuddy'),
    manual('qoder'), manual('qoder-cn'), manual('copilot-vscode'), manual('qoder-desktop'),
    manual('workbuddy-global'), manual('qoder-desktop-cn'),
  ];
  const original = clients.slice();
  const [visible, optional] = directory(clients, 'zh').split('<details');
  expect(clientIds(visible!)).toEqual(['antigravity', 'gemini', 'claude', 'claude-desktop', 'codex', 'pi', 'omp', 'copilot']);
  expect(clientIds(optional!)).toEqual(['workbuddy', 'workbuddy-global', 'qoder', 'qoder-cn', 'qoder-desktop', 'qoder-desktop-cn', 'copilot-vscode']);
  expect(clients).toEqual(original);
  expect(batchTargets(clients, 'takeover')).toEqual(original.slice(1, 8));
  expect(clientIds(directory(clients, 'en', 'copilot'))).toEqual(['copilot', 'copilot-vscode']);
  const absent = clients.map(a => ({ ...a, detected: false }));
  vi.stubGlobal('window', { localStorage: { getItem: () => '["claude-desktop"]' } });
  const [pinned, , undetected] = directory(absent, 'zh').split('<details');
  expect(clientIds(pinned!)).toEqual(['claude-desktop']);
  expect(clientIds(undetected!)).toEqual(['antigravity', 'gemini', 'claude', 'codex', 'pi', 'omp', 'copilot']);
});

it.each(['zh', 'en'] as const)('keeps active, detected and review rows visible, with an explicit discovery scope (%s)', lang => {
  const clients: AgentInfo[] = [base, missing, added,
    { ...missing, id: 'codex', name: 'Codex', state: 'managed' },
    { ...missing, id: 'pi', name: 'Pi', state: 'conflict', issue: 'changed' },
    { ...missing, id: 'qoder', name: 'Qoder', state: 'assisted', issue: undefined }];
  const page = directory(clients, lang);
  const [visible, collapsed] = page.split('<details class="agent-others agent-manual">');
  for (const name of ['Claude', 'Codex', 'Pi']) expect(visible).toContain(name);
  expect(collapsed).toContain('data-agent="manual-group"');
  expect(collapsed).toContain('data-agent="undetected"');
  for (const name of ['Qoder', 'ZCode', 'Gemini CLI']) {
    expect(visible).not.toContain(name);
    expect(collapsed).toContain(name);
  }
  expect(collapsed).toContain(lang === 'zh' ? '默认配置、常见安装位置和本机管理记录' : 'default settings, common install locations and local management records');
  const manual = directory(clients, lang, 'qoder');
  expect(manual).toContain('Qoder');
  expect(manual).not.toMatch(/<details|ZCode|Gemini CLI|data-agent="pin"/);
  const found = directory(clients, lang, 'gemini');
  expect(found).toContain('Gemini CLI');
  expect(found).toContain('data-agent="pin"');
  expect(found).not.toMatch(/<details|ZCode/);
  const none = directory(clients, lang, 'unknown');
  expect(none).toContain(lang === 'zh' ? '没有匹配的客户端' : 'No matching clients');
  expect(none).toContain(lang === 'zh' ? '清除筛选' : 'Clear filter');
  expect(directory([missing], lang)).toContain(lang === 'zh' ? '尚未检测到客户端' : 'No clients detected');
});

it('persists only supported identifiers and never grants detection, bulk actions or sandbox access to local pins', () => {
  let value = '["unknown","mistake",42]';
  const storage = { getItem: vi.fn(() => value), setItem: vi.fn((_key: string, next: string) => { value = next; }) };
  vi.stubGlobal('window', { localStorage: storage });
  const clients = [base, missing];
  const pinned = list.toggleClientPin(list.readClientPins(false), missing.id, clients, false);
  expect(value).toBe('["gemini"]');
  expect(directory(clients, 'zh')).toContain('aria-pressed="true"');
  expect(directory(clients, 'zh')).not.toContain('agent-others');
  expect(directory([{ ...missing, detected: true }], 'zh')).toContain('取消固定');
  expect(missing.detected).toBe(false);
  expect(batchTargets(clients, 'takeover')).toEqual([base]);
  storage.getItem.mockClear();
  const isolated = directory(clients, 'zh', '', true);
  expect(isolated).toContain('仅检测隔离目录');
  expect(isolated).toContain('agent-others');
  list.toggleClientPin(pinned, missing.id, clients, true);
  expect(storage.getItem).not.toHaveBeenCalled();
  expect(storage.setItem).toHaveBeenCalledTimes(1);
  list.toggleClientPin(pinned, missing.id, clients, false);
  expect(value).toBe('[]');
  value = '{';
  expect(list.readClientPins(false).size).toBe(0);
  storage.setItem.mockImplementation(() => { throw new Error('disabled'); });
  expect(list.toggleClientPin(new Set(), missing.id, clients, false).has(missing.id)).toBe(true);
});

it('lets only passive row surfaces toggle details, including clicks on artwork or the status', () => {
  const surface = (closest: string, defaultPrevented = false) => list.isRowSurface({
    defaultPrevented, target: { closest: (selector: string) => selector.split(',').includes(closest) ? {} : null } as unknown as Element,
  });
  for (const tag of ['button', 'a', 'input', '[role="switch"]', '[role="link"]']) expect(surface(tag)).toBe(false);
  for (const tag of ['div', 'span', 'svg', 'small']) expect(surface(tag)).toBe(true);
  expect(surface('span', true)).toBe(false);
});

it.each(['zh', 'en'] as const)('keeps list navigation stable and provides independent restart and undo controls (%s)', lang => {
  const restart = vi.fn();
  const bridge = { state: { status: 'missing', configExists: false } as Takeover, toggle: vi.fn(), refresh: vi.fn(), busy: false };
  const api = { sandbox: false, list: vi.fn(), preview: vi.fn(), apply: vi.fn() };
  const page = (pending: boolean) => render(h(AgentAccess, {
    api, routes: { version: 1, slots: [], defaultSlotId: '' }, manual: vi.fn(), ccSwitch: vi.fn(), openRoutes: vi.fn(),
    bridge: { ...bridge, restart: pending ? restart : undefined },
  }), lang);
  const missingPage = page(false);
  expect(missingPage.split('<details')[0]).not.toContain('data-agent-row="antigravity"');
  const pending = page(true);
  expect(pending.split('<details')[0]).toContain('data-agent="restart"');
  expect(pending).toContain(lang === 'zh' ? '客户端列表' : 'Clients');
  expect(pending).toContain(lang === 'zh' ? '重新检测' : 'Rescan');
  expect(pending).not.toContain('data-agent="routes"');
  expect(pending).not.toMatch(/收起说明|Hide details/);
  vi.spyOn(list, 'AgentList').mockImplementation(({row}) => h('section', null, row(added)));
  const undo = page(false);
  expect(undo).toContain('data-agent="setup" data-agent-action="undo"');
  expect(undo).toContain(lang === 'zh' ? '撤销添加 ZCode' : 'Undo addition of ZCode');
  expect(undo).not.toContain('data-agent="gateway"');
  expect(restart).not.toHaveBeenCalled();
  expect(api.apply).not.toHaveBeenCalled();
});


it('keeps manual setup clients in their own section regardless of detection, traffic and old pins', () => {
  const manual: AgentInfo = { ...added, detected: true, verified: true, defaultCapable: false, actions: ['add','restore'] };
  vi.stubGlobal('window', { localStorage: { getItem: () => '["zcode"]' } });
  const page = directory([base, manual], 'zh');
  expect(page.split('<details')[0]).not.toContain('ZCode');
  expect(page).toContain('data-agent="manual-group"');
  expect(page).toContain('已添加 1');
  expect(page).not.toContain('data-agent="pin"');
  expect(page).not.toContain('data-agent="undetected"');
  expect(directory([manual], 'zh')).toContain('尚未检测到可接管的客户端');
  expect(directory([manual], 'zh', 'zcode')).not.toContain('<details');
  expect(list.canManageDefault({ ...base, defaultCapable: false })).toBe(false);
  expect(list.canManageDefault({ ...base, state: 'assisted', defaultCapable: true })).toBe(false);
  expect(list.canManageDefault({ ...base, actions: ['add'] })).toBe(false);
  expect(list.canManageDefault({ ...added, actions: ['add','takeover','restore'] })).toBe(true);
});

it.each(['zh', 'en'] as const)('shows an off state and a separate undo for an earlier optional model (%s)', lang => {
  const optional: AgentInfo = { ...base, state: 'added', defaultCapable: true, actions: ['takeover', 'add', 'restore'], verified: true };
  const api = { sandbox: false, list: vi.fn(), preview: vi.fn(), apply: vi.fn() };
  const show = (client: AgentInfo) => {
    vi.spyOn(list, 'AgentList').mockImplementation(({row}) => h('section', null, row(client)));
    return render(h(AgentAccess, { api, routes: { version: 1, slots: [], defaultSlotId: '' }, manual: vi.fn(), ccSwitch: vi.fn() }), lang).split('</section>')[0]!;
  };
  const page = show(optional);
  expect(page).toContain('data-agent-action="undo"');
  expect(page).toContain('aria-checked="false"');
  expect(page).toContain(lang === 'zh' ? '已添加 · 已验证' : 'Added · Verified');
  expect(page).not.toContain(lang === 'zh' ? '已接管' : 'Managed');
  expect(show({ ...optional, state: 'managed' })).toContain('aria-checked="true"');
  const manual = show({ ...optional, defaultCapable: false, verified: false });
  expect(manual).toContain('data-agent="select"');
  expect(manual).toContain('data-agent-action="undo"');
  expect(manual).not.toContain('data-agent="gateway"');
  for (const uncertain of [
    { ...optional, state: 'conflict', issue: 'changed' },
    { ...optional, state: 'managed', issue: 'revoked' },
  ] as const) {
    const review = show(uncertain);
    expect(review).toContain('data-agent="review"');
    expect(review).not.toContain('data-agent="gateway"');
    expect(review).not.toContain('data-agent-action="undo"');
    expect(review).not.toContain(lang === 'zh' ? '已验证' : 'Verified');
  }
  expect(api.preview).not.toHaveBeenCalled();
  expect(api.apply).not.toHaveBeenCalled();
});

it('supports restoration when the last model was removed and blocks a new takeover', () => {
  const api = { sandbox: false, list: vi.fn(), preview: vi.fn(), apply: vi.fn() };
  const show = (state: 'managed' | 'off') => {
    vi.spyOn(list, 'AgentList').mockImplementation(({row}) => h('section', null, row({
      ...base, state, detected: true, defaultCapable: true, actions: ['takeover','restore'],
    })));
    return render(h(AgentAccess, { api, routes: { version: 1, slots: [], defaultSlotId: '' },
      configure: vi.fn(), manual: vi.fn(), ccSwitch: vi.fn() }), 'en');
  };
  expect(show('managed')).toMatch(/data-agent="gateway"[^>]+aria-checked="true" aria-haspopup="dialog" title=/);
  expect(show('off')).toMatch(/data-agent="gateway"[^>]+aria-checked="false"[^>]+disabled/);
  expect(api.preview).not.toHaveBeenCalled();
  expect(api.apply).not.toHaveBeenCalled();
});
