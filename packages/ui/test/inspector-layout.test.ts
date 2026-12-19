import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { RecordEntry } from '../src/api/client';
import LiveInspector, { RecordManager } from '../src/components/LiveInspector';
import { BillingDetails, SpendingTable } from '../src/components/UsageBudgetPanel';
import { RequestDetails } from '../src/components/inspector/RequestDetails';
import {
  configurationLinks,
  detectRepeatedFirstChunkTimeout,
  detectSuspectedContextCeiling,
  diagnoseRecord,
  isSuspectedContextCeiling403,
  observedStats,
  requestResult,
} from '../src/components/inspector/analyze';
import { UsageOverview } from '../src/components/inspector/UsageOverview';
import { nextFailure, requestNotice } from '../src/feedback';
import GuardStats from '../src/components/GuardStats';
import { I18nContext, type Lang } from '../src/i18n';

function entry(id: string, overrides: Partial<RecordEntry> = {}): RecordEntry {
  return {
    id,
    timestamp: new Date().toISOString(),
    slotId: 'group',
    upstreamName: 'Provider',
    upstreamId: 'provider',
    protocol: 'openai',
    targetModel: id,
    isStream: true,
    statusCode: 200,
    totalMs: 10200,
    imageCount: 0,
    hasImages: false,
    toolCount: 1,
    sanitizations: [],
    failoverAttempts: [],
    ...overrides,
  };
}

function render(records: RecordEntry[], lang: Lang) {
  return renderToStaticMarkup(
    h(
      I18nContext.Provider,
      { value: lang },
      h(LiveInspector, {
        streaming: true,
        records,
        clear: () => {},
        fetchErrorLogs: async () => [],
        fetchStats: async () => {
          throw Error('Stats are asynchronous');
        },
      }),
    ),
  );
}

function details(record: RecordEntry, lang: Lang) {
  return renderToStaticMarkup(h(I18nContext.Provider, { value: lang }, h(RequestDetails, { record, close: () => {} })));
}

it.each(['zh', 'en'] as const)('separates local repairs and historical model corrections in %s', lang => {
  const summary = (toolRetried: number, correctedTool: number) => renderToStaticMarkup(
    h(I18nContext.Provider, { value: lang }, h(UsageOverview, {
      period:'day', setPeriod:() => {}, records:[], model:'', limited:false,
      stats:{ ...observedStats([], 'day'), outcomes:{ toolRepaired:3, toolRejected:1, toolRetried, correctedTool } },
    })),
  );
  expect(summary(0,0)).toContain(lang === 'zh' ? '本地修复工具参数 3' : 'Local argument repairs 3');
  const legacy = lang === 'zh' ? '历史纠正请求' : 'Legacy correction requests';
  const issued = lang === 'zh' ? '历史纠正后发出调用' : 'Legacy calls issued after correction';
  expect(summary(0,0)).not.toContain(legacy);
  expect(summary(2,0)).toContain(legacy + ' 2');
  expect(summary(2,0)).not.toContain(issued);
  expect(summary(2,1)).toContain(issued + ' 1');
});

it.each([
  ['Upstream first-chunk timeout', '网关等待首包超时', 'Gateway first-chunk timeout'],
  ['Upstream stream stalled (idle watchdog)', '网关断流超时', 'Gateway stream idle timeout'],
  ['Upstream returned HTTP 504: Upstream first-chunk timeout', '上游返回超时', 'Upstream returned a timeout'],
  ['timeout', '请求超时', 'Request timed out'],
])('distinguishes the source of a 504 for %s', (errorMessage, zh, en) => {
  const record = entry('model', {
    statusCode: 504, errorMessage, totalMs: 60002,
    sanitizations: [{ rule: 'replay_blocked', detail: 'Delivery uncertain. No automatic replay.' }],
  });
  expect(requestResult(record, 'zh')).toEqual({ tone: 'error', label: zh });
  expect(render([record], 'en')).toContain(en);
  const html = details(record, 'zh');
  expect(html).toContain('停止自动重发');
  expect(html).toContain('核对工具回执和用量');
  expect(html).toContain('无法确认上游是否已处理请求');
  expect(html).not.toContain('请稍后重试');
  expect(diagnoseRecord({ ...record, sanitizations: [] }, 'en')?.advice).toContain('Check results and usage');
});

it.each([408, 500, 502, 504])('does not promise an unbilled or unexecuted request after HTTP %i', statusCode => {
  const record = entry('model', { statusCode, errorMessage:'Upstream returned HTTP ' + statusCode,
    sanitizations: [{ rule:'replay_blocked', detail:'Delivery uncertain. No automatic replay.' }] });
  const html = details(record, 'en');
  expect(html).toContain('Upstream processing is uncertain');
  expect(html).toContain('Check tool results and usage.');
  expect(html).not.toMatch(/unbilled|not charged|not executed|retry later/i);
});

it('records additional waiting without claiming another model call or a backup', () => {
  const record = entry('slow', { responseState: 'tool', sanitizations: [
    { rule: 'wait_extended', detail: 'first 30000 -> 60000 ms' },
    { rule: 'wait_extended', detail: 'idle 60000 -> 120000 ms' },
  ] });
  expect(requestNotice(record)).toBe('none');
  expect(requestResult(record, 'zh')).toEqual({ tone: 'ok', label: '延长等待后返回' });
  const html = details(record, 'zh');
  expect(html).toContain('首包等待 30 → 60 秒');
  expect(html).toContain('断流等待 60 → 120 秒');
  expect(details(record, 'en')).toContain('Kept waiting on the same request.');
  expect(requestResult({ ...record, responseState: 'incomplete' }, 'en').tone).toBe('warning');
});

it.each(['answer', 'tool', 'incomplete'] as const)('warns once when a malformed tool is blocked alongside %s', responseState => {
  const record = entry('model', { responseState, sanitizations: [
    { rule: 'tool_arg_coerced', detail: 'Normalized unambiguous required tool argument names locally' },
    { rule: 'tool_arguments_missing', detail: 'Blocked an incomplete tool call before execution' },
  ] });
  expect(nextFailure(null, record)).toBe(record);
  expect(requestNotice(record)).toBe('tool');
  expect(requestResult(record, 'zh').tone).toBe('warning');
  const diagnosis = diagnoseRecord(record, 'zh')!;
  expect(diagnosis.title).toContain('必填参数');
  expect(diagnosis.advice).toContain('核对工具回执');
  expect(diagnosis.advice.includes('其他工具调用')).toBe(responseState === 'tool');
  expect(details(record, 'en')).toContain('without an extra model request for this repair');
});

it('keeps repaired arguments quiet and distinguishes a repeated tool ID from markup filtering', () => {
  const fixed = entry('tool', { responseState: 'tool', sanitizations: [
    { rule: 'tool_arg_coerced', detail: 'Normalized unambiguous required tool argument names locally' },
    { rule: 'response_control_filtered', detail: 'Removed agent control markup from reply' },
  ] });
  expect(requestNotice(fixed)).toBe('none');
  expect(requestResult(fixed, 'en')).toEqual({ tone:'ok', label:'Arguments repaired' });
  const duplicate = entry('tool', { responseState: 'tool', sanitizations: [
    { rule: 'response_control_filtered', detail: 'Blocked a repeated tool call ID before execution' },
  ] });
  expect(requestNotice(duplicate)).toBe('tool');
  expect(requestResult(duplicate, 'zh').tone).toBe('warning');
  expect(details(duplicate, 'en')).toContain('Check the result of the first call.');
  expect(nextFailure(duplicate, fixed)).toBeNull();
});

it('separates a successful backup from an alias fallback, a skipped call and a primary retry', () => {
  const record = entry('m', { responseState:'answer',
    failoverAttempts:[{ upstreamId:'provider', model:'m', statusCode:503, error:'service unavailable' }],
    sanitizations:[{ rule:'failover_triggered', detail:'Unknown model alias fell back to default slot' }],
  });
  expect(configurationLinks(record)).toEqual([]);
  expect(requestResult(record, 'en').label).toBe('Answer');
  record.sanitizations.push({ rule:'transient_retry', detail:'Retried' });
  expect(requestResult(record, 'en').label).toBe('After retry');
  record.sanitizations.push({ rule:'global_failover', detail:'Primary failed' });
  const backup = { slotId:'group', upstreamId:'provider', upstreamName:'Provider', model:'m',
    keyAlias:'key', role:'backup', elapsedMs:13, backup:true };
  record.billing = [{ ...backup, skipped:'pool' }];
  expect(requestResult(record, 'en').label).not.toContain('Backup');
  record.billing.push({ ...backup, statusCode:200 });
  expect(requestResult(record, 'en').label).toBe('Backup used');
  expect(details(record, 'zh')).toContain('全局备援已接手请求');
  expect(requestResult({ ...record, responseState:'incomplete' }, 'en').tone).toBe('warning');
});

it.each(['en', 'zh'] as const)('shows request outcomes and direct detail controls in %s', (lang) => {
  const html = render(
    [
      entry('first', { responseState: 'tool' }),
      entry('pending', { responseState: 'incomplete' }),
      entry('cancel', { statusCode: 499 }),
      entry('limit', { statusCode: 429, retryAfterSeconds: 20 }),
    ],
    lang,
  );
  expect(html.match(/<button[^>]*class="feed-row [^"]+"[^>]*aria-haspopup="dialog"/g)).toHaveLength(4);
  expect(html).toContain('class="manage" aria-haspopup="dialog"');
  expect(html).toContain(lang === 'en' ? 'Manage' : '管理记录');
  expect(html).not.toContain('class="primary-button discard"');
  expect(html).toContain('HTTP 200');
  expect(html).toContain('HTTP 499');
  expect(html).toContain('HTTP 429');
  expect(html).toContain('10.2 s');
  for (const text of lang === 'en'
    ? [
        'Tool sent',
        'No complete reply received',
        'Cancelled',
        'Upstream rate limit',
        'Error log',
        'Filter by status',
      ]
    : ['工具调用', '未收到完整答复', '客户端取消', '上游触发限流', '异常日志', '状态筛选']) {
    expect(html).toContain(text);
  }
  expect(html).not.toMatch(/<details[^>]* open/);
});

function management(
  step: 'choose' | 'live' | 'errors' | 'reset',
  history: boolean,
  canClear = true,
  lang: Lang = 'en',
) {
  const noop = () => {};
  return renderToStaticMarkup(
    h(
      I18nContext.Provider,
      { value: lang },
      h(RecordManager, { step, history, canClear, choose: noop, confirm: noop, close: noop }),
    ),
  );
}

it('offers a separate reset even when the live list is empty and restricts history to its own entries', () => {
  const live = management('choose', false, false);
  expect(live).toContain('Clear live requests…');
  expect(live).toMatch(/<button type="button" disabled=""/);
  expect(live).toContain('Clear and reset statistics…');
  expect(live).not.toMatch(/class="record-reset" disabled/);
  const history = management('choose', true);
  expect(history).toContain('Clear error log…');
  expect(history).not.toContain('Clear live requests…');
  expect(history).not.toContain('record-reset');
  expect(history).not.toContain('discard');
});

it('requires a matching feed and fresh data before confirming a deletion', () => {
  for (const html of [
    management('errors', false),
    management('reset', true),
    management('live', true),
    management('errors', true, false),
    management('live', false, false),
  ]) {
    expect(html).toContain('class="primary-button discard" disabled');
  }
  expect(management('reset', false, false)).not.toContain('class="primary-button discard" disabled');
});

it.each(['zh', 'en'] as const)('explains exactly which records will be deleted in %s', (lang) => {
  const live = management('live', false, true, lang);
  const history = management('errors', true, true, lang);
  const reset = management('reset', false, true, lang);
  expect(live).toContain(
    lang === 'zh' ? '保留累计统计和异常日志' : 'Statistics and the error log will be kept',
  );
  expect(history).toContain(
    lang === 'zh' ? '保留实时请求和统计' : 'Live requests and statistics will be kept',
  );
  expect(reset).toContain(lang === 'zh' ? '所有时间段' : 'every reporting period');
  expect(reset).toContain(lang === 'zh' ? '此操作无法撤销' : 'This cannot be undone');
  for (const html of [live, history, reset]) {
    expect(html).toContain('class="secondary-button" autofocus=""');
    expect(html).toContain('class="primary-button discard"');
  }
});

it('plots the newest 60 requests in chronological order when the feed is newest first', () => {
  const rows = Array.from({ length: 62 }, (_, index) => entry('model-' + index));
  const html = render(rows, 'en');
  const titles = Array.from(html.matchAll(/<title>group · (model-[0-9]+) ·/g), (match) => match[1]);
  expect(titles).toEqual(
    rows
      .slice(0, 60)
      .reverse()
      .map((row) => row.targetModel),
  );
});

it('uses the same audit counts for the request and the diagnostics panel', () => {
  const rows = [
    entry('one', { sanitizations: [{ rule: 'history_images_pruned', count: 7, detail: 'history' }] }),
  ];
  expect(render(rows, 'en')).toContain('7 guarded');
  const guards = renderToStaticMarkup(
    h(I18nContext.Provider, { value: 'en' }, h(GuardStats, { records: rows })),
  );
  expect(guards).toContain('7 hits');
});

it.each(['zh', 'en'] as const)('separates skipped, unknown and free calls in %s', (lang) => {
  const base = {
    slotId: 'group',
    upstreamId: 'account',
    upstreamName: 'Provider',
    model: 'shared',
    keyAlias: 'K-123456789abc',
    role: 'primary',
    elapsedMs: 17,
    backup: false,
  };
  const html = renderToStaticMarkup(
    h(
      I18nContext.Provider,
      { value: lang },
      h(BillingDetails, {
        calls: [
          { ...base, statusCode: 429 },
          { ...base, backup: true, role: 'backup', skipped: 'pool' },
          { ...base, backup: true, role: 'backup', statusCode: 200, estimatedUsd: 0 },
        ],
      }),
    ),
  );
  expect(html).toContain('HTTP 429');
  expect(html).toContain(lang === 'zh' ? '尝试 2 次 · 跳过 1 次' : '2 attempted · 1 skipped');
  expect(html).toContain(lang === 'zh' ? '用量未知' : 'Unknown usage');
  expect(html).toContain(lang === 'zh' ? '该备援池未获允许' : 'Backup pool excluded');
  expect(html).toContain(lang === 'zh' ? '最终线路' : 'Final route');
  expect(html.match(/\$0\.00/g)).toHaveLength(1);
});

it('counts only unpriced successes as unknown cost in the spending table', () => {
  const html = renderToStaticMarkup(
    h(
      I18nContext.Provider,
      { value: 'en' },
      h(SpendingTable, {
        rows: [{
          slotId: 'group',
          upstreamId: 'account',
          upstreamName: 'Provider',
          keyAlias: 'K-123456789abc',
          model: 'shared',
          role: 'primary',
          backup: false,
          calls: 3,
          failures: 1,
          skipped: 1,
          measured: 1,
          priced: 1,
          unpricedSuccesses: 1,
          input: 10,
          output: 5,
          cached: 0,
          estimatedUsd: 0.01,
        }],
      }),
    ),
  );
  expect(html).toContain('1 calls with unknown cost');
  expect(html).not.toContain('2 calls with unknown cost');
  expect(html).toContain('1 unknown');
});

it('links gateway 504 timeouts to guard settings and detects repeated first-chunk timeouts', () => {
  const now = Date.parse('2026-12-19T02:00:00.000Z');
  const timeout = (id: string, ts: string) => entry(id, {
    timestamp: ts,
    upstreamId: 'relay',
    upstreamName: 'Relay',
    statusCode: 504,
    errorMessage: 'Upstream first-chunk timeout',
  });
  const bufferedOk = entry('ok', {
    timestamp: '2026-12-19T01:20:00.000Z',
    upstreamId: 'relay',
    upstreamName: 'Relay',
    statusCode: 200,
    ttfbMs: 32000,
    totalMs: 32020,
  });
  expect(configurationLinks(timeout('t1', '2026-12-19T01:00:00.000Z'))).toEqual(['guard']);
  const upstreams = [{ id: 'relay', name: 'Relay', enabled: true }] as Parameters<typeof detectRepeatedFirstChunkTimeout>[1];
  const two = [timeout('t1', '2026-12-19T01:00:00.000Z'), timeout('t2', '2026-12-19T01:10:00.000Z')];
  expect(detectRepeatedFirstChunkTimeout(two, upstreams, now)).toBeNull();
  const three = [...two, timeout('t3', '2026-12-19T01:30:00.000Z'), bufferedOk];
  expect(detectRepeatedFirstChunkTimeout(three, upstreams, now)).toEqual({
    upstreamId: 'relay',
    upstreamName: 'Relay',
    count: 3,
    bufferedLikely: true,
    recommendedSec: 90,
  });
  const relaxed = [{ id: 'relay', name: 'Relay', enabled: true, ttfbTimeoutMs: 90_000 }] as Parameters<typeof detectRepeatedFirstChunkTimeout>[1];
  expect(detectRepeatedFirstChunkTimeout(three, relaxed, now)).toBeNull();
});

it('distinguishes empty large-context 403 relay ceilings from auth 403 and suggests a paired context cap', () => {
  const now = Date.parse('2026-12-19T06:00:00.000Z');
  const auth403 = entry('auth', {
    timestamp: '2026-12-19T05:00:00.000Z',
    statusCode: 403,
    totalMs: 180,
    toolCount: 2,
    errorMessage: 'Upstream returned HTTP 403: Invalid API key',
    inboundSummary: { turnCount: 2, estimatedInputTokens: 600 },
  });
  expect(isSuspectedContextCeiling403(auth403)).toBe(false);
  expect(diagnoseRecord(auth403, 'zh')?.title).toContain('鉴权失败');
  expect(configurationLinks(auth403)).toEqual([]);

  const ceiling403 = (id: string, ts: string) => entry(id, {
    timestamp: ts,
    slotId: 'neon-relay',
    upstreamId: 'relay',
    upstreamName: 'Relay',
    statusCode: 403,
    totalMs: 4800,
    toolCount: 130,
    errorMessage: 'Upstream returned HTTP 403: ',
    inboundSummary: { turnCount: 78, estimatedInputTokens: 105_000 },
  });
  const okChat = entry('ok', {
    timestamp: '2026-12-19T05:10:00.000Z',
    slotId: 'neon-relay',
    upstreamId: 'relay',
    upstreamName: 'Relay',
    statusCode: 200,
    totalMs: 3200,
    usage: { promptTokenCount: 94_651, candidatesTokenCount: 1200, totalTokenCount: 95_851 },
  });

  expect(isSuspectedContextCeiling403(ceiling403('c1', '2026-12-19T05:20:00.000Z'))).toBe(true);
  expect(diagnoseRecord(ceiling403('c1', '2026-12-19T05:20:00.000Z'), 'zh')?.title).toContain('隐性上限');
  expect(configurationLinks(ceiling403('c1', '2026-12-19T05:20:00.000Z'))).toEqual(['context']);

  const slots = [{
    slotId: 'neon-relay',
    displayName: 'Neon Relay',
    maxTokens: 1_048_576,
    maxOutputTokens: 65_536,
    supportsImages: true,
    targets: [{ upstreamId: 'relay', model: 'gemini-4-neon' }],
  }] as Parameters<typeof detectSuspectedContextCeiling>[1];

  const records = [
    okChat,
    ceiling403('c1', '2026-12-19T05:20:00.000Z'),
    ceiling403('c2', '2026-12-19T05:30:00.000Z'),
  ];
  expect(detectSuspectedContextCeiling(records, slots, now)).toEqual({
    slotId: 'neon-relay',
    slotName: 'Neon Relay',
    upstreamName: 'Relay',
    count: 2,
    currentMaxTokens: 1_048_576,
    recommendedMaxTokens: 90_000,
    recommendedMaxOutputTokens: 45_000,
    maxSuccessTokens: 94_651,
    shortChatSucceeded: true,
  });

  // Alert clears once the user tightens the slot window.
  const tightened = [{ ...slots[0]!, maxTokens: 90_000, maxOutputTokens: 45_000 }];
  expect(detectSuspectedContextCeiling(records, tightened, now)).toBeNull();
});
