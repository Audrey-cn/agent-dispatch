import { createElement as h, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { DispatchAPI, DispatchTask } from '../src/api/client';
import { checkInput, pinnedRoute, reasonText, runOnce, taskState, textLimit } from '../src/dispatch';
import DispatchDeck, {
  BatchResults, DispatchHistory, DispatchResult, RoutePicker, SummaryApproval,
} from '../src/components/DispatchDeck';
import { DispatchFigures } from '../src/components/DispatchOverview';
import { Workspace } from '../src/components/Workspace';
import { I18nContext, type Lang } from '../src/i18n';

const screen = (content: ReactNode, lang: Lang) =>
  renderToStaticMarkup(h(I18nContext.Provider, { value: lang }, content));
const route = { id: 'route-opaque', slot: 'Polaris', provider: 'Provider A', model: 'Summary target' };
const input = { kind: 'summarize' as const, text: 'Only after approval <script>\nSecond line.', routes: [route] };
const other = { id: 'second-id', slot: 'Studio', provider: 'Provider B', model: 'Second model' };
const third = { id: 'third-id', slot: 'Research', provider: 'Provider C', model: 'Third model' };
const task: DispatchTask = {
  id: 'task-123456', createdAt: 1797000000000, kind: 'summarize', state: 'review',
  reason: 'independent_review_required', artifact: '<b>Plain text.</b>', inputTokens: 17,
  artifactSha256: 'a'.repeat(64),
};

function bridge() {
  return {
    status: vi.fn(async () => ({ available: true, version: '1', routes: [route] })),
    stats: vi.fn(), overview: vi.fn(),
    page: vi.fn(), cancel: vi.fn(), onChange: vi.fn(() => () => {}),
    run: vi.fn(async (_input: Parameters<DispatchAPI['run']>[0]) => task),
    list: vi.fn(async () => []),
    get: vi.fn(async () => task), review: vi.fn(async () => task),
  } satisfies DispatchAPI;
}

it('measures UTF-8 bytes and rejects invalid, empty and oversized input', () => {
  expect(checkInput('🌔')).toEqual({ bytes: 4, issue: null });
  expect(checkInput('调度')).toEqual({ bytes: 6, issue: null });
  expect(checkInput('x'.repeat(textLimit)).issue).toBeNull();
  expect(checkInput('界'.repeat(5462)).issue).toBe('size');
  expect(checkInput('\n\t  ').issue).toBe('empty');
  expect(checkInput('a\0b').issue).toBe('invalid');
  expect(checkInput('\ud800').issue).toBe('invalid');
});

it.each(['count', 'json'] as const)('runs %s without any external route or text rewriting', async (kind) => {
  const api = bridge();
  const text = kind === 'count' ? ' one \n\n  two \r\n' : '{"z":1234567890123456789, "a": null}';
  await runOnce(api, { kind, text }, () => true);
  expect(api.status).not.toHaveBeenCalled();
  expect(api.run).toHaveBeenCalledExactlyOnceWith({ kind, text, requestId: expect.stringMatching(/^[a-f\d-]{36}$/) });
});

it('submits the exact reviewed text and only the approved route ID, with a new UUID per action', async () => {
  const api = bridge();
  await runOnce(api, input, () => true);
  await runOnce(api, input, () => true);
  expect(api.run).toHaveBeenCalledTimes(2);
  const [[first], [second]] = api.run.mock.calls;
  expect(first).toEqual({ kind: 'summarize', text: input.text, routeId: route.id, requestId: expect.any(String) });
  expect(first.requestId).not.toBe(second.requestId);
});

it.each(['id', 'model', 'provider', 'slot'])('does not send when route %s changes after approval', async (field) => {
  const changed = { ...route, [field]: 'changed' };
  const api = bridge();
  api.status.mockResolvedValue({ available: true, version: '1', routes: [changed] });
  expect(pinnedRoute([changed], route)).toBeUndefined();
  expect(await runOnce(api, input, () => true)).toBeUndefined();
  expect(api.run).not.toHaveBeenCalled();
});

it('does not submit after leaving the page or losing the runtime, and never retries a rejected call', async () => {
  const api = bridge();
  await runOnce(api, input, () => false);
  api.status.mockRejectedValueOnce(new Error('disconnected'));
  await runOnce(api, input, () => true);
  api.status.mockResolvedValueOnce({ available: false, routes: [], version: '1' });
  await runOnce(api, input, () => true);
  await expect(runOnce(api, { ...input, text: '   ' }, () => true)).rejects.toThrow();
  expect(api.run).not.toHaveBeenCalled();
  api.run.mockRejectedValueOnce(new Error('lost receipt'));
  await expect(runOnce(api, input, () => true)).rejects.toThrow('lost receipt');
  expect(api.run).toHaveBeenCalledTimes(1);
});

it.each(['zh', 'en'] as const)('exposes a desktop workspace entry and handles a missing bridge in %s', (lang) => {
  const render = (desktop: boolean) => screen(h(Workspace, {
    desktop, page: 'routing', lang, setPage: vi.fn(), diagnose: vi.fn(), issue: false, mac: false,
    notice: null, children: 'content',
  }), lang);
  expect(render(true)).toContain('data-page="dispatch"');
  expect(render(false)).not.toContain('data-page="dispatch"');
  expect(render(true)).toContain(lang === 'zh' ? '任务调度' : 'Dispatch');
  expect(screen(h(DispatchDeck, {}), lang)).toContain(lang === 'zh' ? '桌面版' : 'desktop');
  const api = bridge();
  const html = screen(h(DispatchDeck, { api }), lang);
  for (const kind of ['prompt', 'review', 'count', 'json', 'summarize']) expect(html).toContain('data-dispatch-kind="' + kind + '"');
  expect(html).toContain('data-dispatch-kind="prompt" aria-pressed="true"');
  const draft = screen(h(DispatchDeck, { api, initialKind: 'review', initialText: 'Check my draft', showQueue: vi.fn() }), lang);
  expect(draft).toContain('data-dispatch-kind="review" aria-pressed="true"');
  expect(draft).toContain('Check my draft');
  expect(draft).toContain('data-dispatch="queue"');
  expect(html).toContain(lang === 'zh' ? '本机独立任务库' : 'separate task library');
  expect(html).toMatch(/data-dispatch="run"[^>]*disabled/);
  expect(api.run).not.toHaveBeenCalled();
});

it.each(['zh', 'en'] as const)('requires an explicit summary confirmation with real route and cost context in %s', (lang) => {
  const confirm = vi.fn();
  const html = screen(h(SummaryApproval, { input, confirm, cancel: vi.fn() }), lang);
  for (const value of [route.slot, route.model, route.provider, 'Only after approval &lt;script&gt;', 'Second line.'])
    expect(html).toContain(value);
  for (const value of lang === 'zh'
    ? ['外部供应商', '可能产生费用', '仅尝试一次', '不自动重试', '本机独立任务库']
    : ['external provider', 'Charges may apply', 'One attempt', 'No automatic retry', 'local task library'])
    expect(html).toContain(value);
  expect(html).not.toContain(route.id);
  expect(html).toContain('data-dispatch="confirm"');
  expect(confirm).not.toHaveBeenCalled();
});

it.each(['zh', 'en'] as const)('only permits reviewing a reviewable task and renders history safely in %s', (lang) => {
  const review = vi.fn();
  const result = (next: DispatchTask) => screen(h(DispatchResult, { task: next, available: true, review }), lang);
  const html = result(task);
  expect(html).toContain('&lt;b&gt;Plain text.&lt;/b&gt;');
  expect(html).toContain('17 / — tokens');
  expect(html).toContain('data-dispatch="accept"');
  expect(html).toContain('data-dispatch="reject"');
  const incomplete = result({ ...task, artifactSha256: undefined });
  expect(incomplete).not.toContain('data-dispatch="accept"');
  expect(incomplete).not.toContain('data-dispatch="reject"');
  expect(result({ ...task, input: 'source text' })).toContain('source text');
  expect(result({ ...task, events: [{ state: 'running', at: task.createdAt }] })).toContain('data-dispatch="events"');
  for (const state of ['pending', 'running', 'uncertain', 'failed', 'cancelled', 'accepted', 'rejected']) {
    expect(result({ ...task, state })).not.toContain('data-dispatch="accept"');
    expect(result({ ...task, state })).not.toContain('data-dispatch="reject"');
  }
  expect(taskState({ ...task, state: 'failed', reason: 'rejected' })).toBe('rejected');
  expect(reasonText({ ...task, reason: 'other' }, lang)).toBe('other');
  expect(result({ ...task, state: 'uncertain', reason: 'timeout' })).toContain(lang === 'zh' ? '未自动重发' : 'Nothing was resent');
  const history = screen(h(DispatchHistory, { history: [task], current: task.id, busy: false, failed: false, select: vi.fn() }), lang);
  expect(history).toContain('data-task-id="' + task.id + '"');
  expect(history).not.toContain('Plain text.');
  expect(review).not.toHaveBeenCalled();
});

it('shows measured dispatch usage as a subset and keeps missing data unknown', () => {
  const jobs = {total: 2, count: 1, json: 0, summarize: 1, prompt: 0, reviewText: 0, accepted: 1, review: 1,
    pending: 0, running: 0, uncertain: 0, other: 0};
  const markup = screen(h(DispatchFigures, { jobs, usage: {
    dispatchRequests: 1, dispatchTokens: 32,
  }}), 'zh');
  expect(markup).toContain('32 tokens');
  expect(markup).toContain('已计入上方');
  const missing = screen(h(DispatchFigures, { jobs, usage: {
    dispatchRequests: 1, dispatchTokens: 0, dispatchUnknownUsage: 1,
  }}), 'en');
  expect(missing).toContain('1 unknown');
  expect(missing).not.toContain('0 tokens');
  const absent = screen(h(DispatchFigures, { jobs: null }), 'zh');
  expect(absent).toContain('任务统计不可用');
  expect(absent).toContain('累计用量不可用');
});

it.each(['prompt', 'review', 'summarize'] as const)('submits %s in parallel with a fresh ID per target and no replay', async kind => {
  const api = bridge();
  const routes = [route, other, third];
  api.status.mockResolvedValue({ available: true, version: '1', routes });
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  api.run.mockImplementationOnce(async () => { await wait; return task; })
    .mockImplementationOnce(() => { throw Error('missing receipt'); })
    .mockResolvedValueOnce({ ...task, id: 'third' });
  const pending = runOnce(api, { kind, text: input.text, routes }, () => true);
  await vi.waitFor(() => expect(api.run).toHaveBeenCalledTimes(3));
  release();
  expect(await pending).toEqual([
    { route, task }, { route: other, task: undefined }, { route: third, task: { ...task, id: 'third' } },
  ]);
  const requests = api.run.mock.calls.map(([request]) => request);
  expect(new Set(requests.map(r => r.requestId)).size).toBe(3);
  expect(requests.map(r => r.routeId)).toEqual(routes.map(r => r.id));
  expect(requests.every(r => r.text === input.text && r.kind === kind)).toBe(true);
  expect(api.status).toHaveBeenCalledTimes(1);
});

it('submits nothing for empty, duplicate, excessive or partially changed selections', async () => {
  const api = bridge();
  const extra = { ...route, id: 'fourth-id' };
  api.status.mockResolvedValue({ available: true, version: '1', routes: [route, other, third, extra] });
  for (const routes of [[], [route, route], [route, other, third, extra], [route, { ...other, provider: 'changed' }]]) {
    expect(await runOnce(api, { ...input, routes }, () => true)).toBeUndefined();
  }
  expect(api.run).not.toHaveBeenCalled();
});

it.each(['zh', 'en'] as const)('identifies every destination, copy, cost and missing receipt in %s', lang => {
  const routes = [route, other, third];
  const picker = screen(h(RoutePicker, { routes, chosen: routes, busy: false, choose: vi.fn() }), lang);
  for (const id of ['route', 'route-2', 'route-3']) expect(picker).toContain('data-dispatch="' + id + '"');
  expect(picker).toMatch(/data-dispatch="add-route"[^>]*disabled/);
  const html = screen(h(SummaryApproval, { input: { ...input, routes }, cancel: vi.fn(), confirm: vi.fn() }), lang);
  expect(html.match(/data-dispatch="target"/g)).toHaveLength(3);
  for (const r of routes) {
    for (const field of [r.model, r.provider, r.slot]) expect(html).toContain(field);
    expect(html).not.toContain(r.id);
  }
  expect(html).toContain(lang === 'zh' ? '共 3 次' : '3 requests in parallel');
  const results = screen(h(BatchResults, {
    rows: [{ route, id: task.id }, { route: other }], history: [task], busy: false, select: vi.fn(),
  }), lang);
  expect(results).toContain(lang === 'zh' ? '未自动重发' : 'Nothing was resent');
  expect(results).toContain(lang === 'zh' ? '待验收' : 'In review');
});
