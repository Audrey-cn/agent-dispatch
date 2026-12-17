import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { RecordEntry } from '../src/api/client';
import LiveInspector, { RecordManager } from '../src/components/LiveInspector';
import { BillingDetails, SpendingTable } from '../src/components/UsageBudgetPanel';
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
