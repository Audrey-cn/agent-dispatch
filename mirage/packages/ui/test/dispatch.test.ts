import { createElement as h, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { DispatchAPI, DispatchTask } from '../src/api/client';
import { checkInput, dispatchPlan, executorReady, pinnedRoute, reasonText, runOnce, taskState, textLimit, type Runtime } from '../src/dispatch';
import DispatchDeck, {
  BatchResults, DispatchHistory, DispatchResult, ExecutorPicker, RoutePicker, SummaryApproval,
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
    status: vi.fn(async (): Promise<Runtime> => ({ available: true, version: '1', routes: [route] })),
    stats: vi.fn(), overview: vi.fn(), quality: vi.fn(async () => []),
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

it.each(['id', 'model', 'provider', 'slot', 'poolId', 'inputPrice', 'outputPrice'])('does not send when route %s changes after approval', async field => {
  const original = { ...route, poolId: 'pool', inputPrice: 1, outputPrice: 2 };
  const changed = { ...original, [field]: field.endsWith('Price') ? 3 : 'changed' };
  const api = bridge();
  api.status.mockResolvedValue({ available: true, version: '1', routes: [changed] });
  expect(pinnedRoute([changed], original)).toBeUndefined();
  expect(await runOnce(api, { ...input, routes: [original] }, () => true)).toBeUndefined();
  expect(api.run).not.toHaveBeenCalled();
});

it('clears every target and consent on executor change, and only stages a recommendation', () => {
  const runtime = { available: true, claudeAvailable: true, routes: [route, other, third] };
  const preview = { type: 'preview' as const, kind: input.kind, text: input.text, runtime };
  const direct = dispatchPlan({ executor: 'api', chosen: runtime.routes }, preview);
  expect(direct.approval?.routes).toEqual(runtime.routes);
  expect(direct.approval?.routes[0]).not.toBe(route);
  const managed = dispatchPlan(direct, { type: 'executor', executor: 'claude' });
  expect(managed).toEqual({ executor: 'claude', chosen: [undefined] });
  expect(dispatchPlan(managed, preview).approval).toBeUndefined();
  const recommended = dispatchPlan(managed, { type: 'routes', chosen: [other] });
  expect(recommended.approval).toBeUndefined();
  expect(dispatchPlan(recommended, { ...preview, runtime: { ...runtime, claudeAvailable: false } }).approval).toBeUndefined();
  const approved = dispatchPlan(recommended, preview);
  expect(approved.approval).toEqual({ ...input, executor: 'claude', routes: [other] });
  expect(dispatchPlan(approved, { type: 'dismiss' })).toEqual(recommended);
  expect(dispatchPlan(approved, { type: 'routes', chosen: [route] }).approval).toBeUndefined();
  expect(dispatchPlan(approved, { type: 'executor', executor: 'api' })).toEqual({ executor: 'api', chosen: [undefined] });
});

it.each(['prompt', 'review', 'summarize'] as const)('binds every %s destination to managed Claude Code without fallback', async kind => {
  const api = bridge();
  const routes = [route, other, third];
  const command = { ...input, kind, routes, executor: 'claude' as const };
  for (const claudeAvailable of [undefined, false]) {
    api.status.mockResolvedValueOnce({ available: true, claudeAvailable, routes });
    expect(await runOnce(api, command, () => true)).toBeUndefined();
  }
  expect(api.run).not.toHaveBeenCalled();
  api.status.mockResolvedValue({ available: true, claudeAvailable: true, routes });
  api.run.mockRejectedValueOnce(Error('unavailable'));
  await runOnce(api, command, () => true);
  expect(api.run.mock.calls.map(([request]) => request)).toEqual(routes.map(r => ({
    executor: 'claude', routeId: r.id, text: input.text, kind, requestId: expect.any(String),
  })));
  await runOnce(api, { ...input, executor: 'api' }, () => true);
  expect(api.run.mock.calls.at(-1)![0]).not.toHaveProperty('executor');
});

it.each(['budget', 'exhausted', 'unavailable'] as const)('does not submit any route if one is blocked by %s', async blocked => {
  const api = bridge();
  const routes = [route, { ...other, blocked }];
  const runtime = { available: true, claudeAvailable: true, routes };
  expect(dispatchPlan({ executor: 'api', chosen: routes }, {
    type: 'preview', kind: input.kind, text: input.text, runtime,
  }).approval).toBeUndefined();
  api.status.mockResolvedValue(runtime);
  for (const executor of ['api', 'claude'] as const) {
    expect(await runOnce(api, { ...input, executor, routes: [route, other] }, () => true)).toBeUndefined();
  }
  expect(api.run).not.toHaveBeenCalled();
});

it.each(['zh', 'en'] as const)('shows execution choices, recipient, blocked routes and accurate receipts in %s', lang => {
  const api = bridge();
  const zh = lang === 'zh';
  const runtime = { available: true, routes: [route] };
  expect(executorReady(runtime, 'api')).toBe(true);
  expect(executorReady({...runtime, dispatchAPI:false}, 'api')).toBe(false);
  expect(executorReady({...runtime, claudeAvailable:true, dispatchClaude:false}, 'claude')).toBe(false);
  expect(executorReady(runtime, 'claude')).toBe(false);
  const unavailable = screen(h(ExecutorPicker, { value: 'api', runtime, disabled: false, choose: vi.fn() }), lang);
  expect(unavailable).toMatch(/data-dispatch="executor-api"[^>]*checked/);
  expect(unavailable).toMatch(/data-dispatch="executor-claude"[^>]*disabled/);
  expect(unavailable).toContain(zh ? '未检测到' : 'No compatible');
  const local = screen(h(DispatchDeck, { api, initialKind: 'count' }), lang);
  expect(local).not.toContain('executor-claude');
  expect(local).not.toContain('data-dispatch="route"');
  const routes = [route, { ...other, blocked: 'exhausted' as const }, { ...third, blocked: 'budget' as const }];
  const picker = screen(h(RoutePicker, { routes, chosen: [route], busy: false, choose: vi.fn() }), lang);
  expect(picker).toContain(zh ? '只调用直连槽位的主模型' : 'direct slot’s primary model at most once');
  expect(picker).toContain(zh ? '共用网关预算，不触发协同或备援' : 'share the gateway budget and skip orchestration and failover');
  expect(picker).toMatch(/data-dispatch="add-route"[^>]*disabled/);
  expect(picker).toMatch(/value="second-id" disabled/);
  expect(picker).toContain(zh ? '额度已用尽' : 'Quota exhausted');
  expect(picker).toContain(zh ? '预算限制' : 'Budget limit');
  const command = { ...input, executor: 'claude' as const, routes: [{ ...route, inputPrice: 0, outputPrice: 1.5 }] };
  const selected = screen(h(ExecutorPicker, {
    value: 'claude', runtime: { ...runtime, claudeAvailable: true }, disabled: false, choose: vi.fn(),
  }), lang);
  expect(selected).toMatch(/data-dispatch="executor-claude"[^>]*checked/);
  expect(selected).toContain(zh ? '不启用工具' : 'no tools');
  const preview = screen(h(SummaryApproval, { input: command, confirm: vi.fn(), cancel: vi.fn(), invalid: 'Expired' }), lang);
  for (const value of ['Claude Code', route.provider, route.slot, route.model, '0 / 1.5', zh ? '空白会话' : 'fresh session',
    zh ? '不启用工具' : 'no tools', zh ? '可能产生费用' : 'Charges may apply']) expect(preview).toContain(value);
  expect(preview).toMatch(/data-dispatch="confirm"[^>]*disabled/);
  const receipt = { ...task, executor: 'claude' as const };
  expect(screen(h(DispatchResult, { task: receipt, available: true, review: vi.fn() }), lang)).toContain('Claude Code');
  expect(screen(h(DispatchHistory, { history: [receipt], busy: false, failed: false, select: vi.fn() }), lang)).toContain('Claude Code');
  expect(screen(h(DispatchResult, { task, available: true, review: vi.fn() }), lang)).toContain(zh ? '直连 API' : 'Direct API');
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
  expect(render(true)).toContain('data-page="home"');
  expect(render(false)).not.toContain('data-page="dispatch"');
  expect(render(true)).toContain(lang === 'zh' ? 'Agent 调度' : 'Agent Dispatch');
  expect(screen(h(DispatchDeck, {}), lang)).toContain(lang === 'zh' ? '桌面版' : 'desktop');
  const api = bridge();
  const html = screen(h(DispatchDeck, { api }), lang);
  for (const kind of ['prompt', 'review', 'count', 'json', 'summarize']) expect(html).toContain('data-dispatch-kind="' + kind + '"');
  expect(html).toContain('data-dispatch-kind="prompt" aria-pressed="true"');
  const draft = screen(h(DispatchDeck, { api, initialKind: 'review', initialText: 'Check my draft', showQueue: vi.fn() }), lang);
  expect(draft).toContain('data-dispatch-kind="review" aria-pressed="true"');
  expect(draft).toContain('Check my draft');
  expect(draft).not.toContain('data-dispatch="queue"');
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
