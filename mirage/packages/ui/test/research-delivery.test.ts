import { createElement as h, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { ResearchStatus } from '../src/api/client';
import { ResearchInvite, ResearchProgress } from '../src/components/Research';
import { ResearchDelivery } from '../src/components/ResearchDelivery';
import { I18nContext } from '../src/i18n';

type Pair = NonNullable<ResearchStatus['delivery']>;
type Lang = 'zh' | 'en';

const checkedAt = Date.UTC(2026, 11, 10, 9, 37);
const nextAt = Date.UTC(2026, 11, 24);
const period = nextAt / 604800000 - 1;
const receiver: Pair = {
  role: 'receiver', receiver: 'Desk', peer: 'Laptop', state: 'connected',
  enabled: true, checkedAt, nextAt,
  inbox: { hasReports: false, period: null, decision: 'empty', shareByBand: {} },
};

function render(node: ReactNode, lang: Lang) {
  return renderToStaticMarkup(h(I18nContext.Provider, { value: lang }, node));
}

function panel(delivery: Pair | undefined, lang: Lang, local: Partial<ResearchStatus> = {}) {
  const change = vi.fn();
  const html = render(h(ResearchDelivery, {
    status: { enabled: true, state: 'collecting', delivery, ...local }, busy: false, change,
  }), lang);
  expect(change).not.toHaveBeenCalled();
  return html;
}

it.each(['zh', 'en'] as const)('keeps delivery separate from local study consent in %s', (lang) => {
  expect(panel(undefined, lang)).toBe('');
  for (const surface of ['welcome', 'upgrade'] as const) {
    const invitation = render(h(ResearchInvite, {
      surface, busy: false, paired: true, enable: vi.fn(),
    }), lang);
    expect(invitation).toContain(lang === 'zh' ? '单独授权' : 'separate permission');
    expect(invitation).not.toContain('data-research="delivery"');
  }
  const pair = { ...receiver, state: 'off' as const, enabled: false };
  for (const state of ['off', 'unavailable'] as const) {
    const off = panel(pair, lang, { enabled: false, state });
    expect(off).toMatch(/data-research="delivery"[^>]*disabled/);
    expect(off).toMatch(/data-research="sync"[^>]*disabled/);
    expect(off).not.toContain('checked=""');
  }
  const eligible = panel(pair, lang);
  expect(eligible).toContain('data-research="delivery"');
  expect(eligible).not.toMatch(/data-research="delivery"[^>]*disabled/);
  expect(eligible).not.toContain('checked=""');
  for (const word of lang === 'zh'
    ? ['Desk', 'Laptop', 'SSH', '15 分钟', '旧周报不补传', '二选一', '统计周结束起最多保留 28 天']
    : ['Desk', 'Laptop', 'SSH', '15 minutes', 'Older reports are excluded', 'manual save', '28 days after the reporting week ends'])
    expect(eligible).toContain(word);
});

it.each(['zh', 'en'] as const)('allows clearing received data while delivery is off, without auto-clearing in %s', (lang) => {
  const empty = panel(receiver, lang);
  expect(empty).toContain('data-research="sync"');
  expect(empty).not.toContain('data-research="clear-inbox"');
  expect(empty).toContain('2026-12-10 09:37 UTC');
  expect(empty).toContain('2026-12-24 00:00 UTC');
  const stopped = panel({
    ...receiver, enabled: false, state: 'off',
    inbox: {
      hasReports: true, period, decision: 'insufficient_evidence',
      shareByBand: { '20-39%': '60-79%' },
    },
  }, lang, { enabled: false, state: 'off' });
  expect(stopped).toMatch(/data-research="sync"[^>]*disabled/);
  expect(stopped).toContain('data-research="clear-inbox"');
  expect(stopped).not.toMatch(/data-research="clear-inbox"[^>]*disabled/);
  expect(stopped).not.toContain(lang === 'zh' ? '确认清空' : 'Confirm clear');
  expect(stopped).toContain(lang === 'zh' ? '不足 20 份' : 'Fewer than 20 distinct reports');
  expect(stopped).not.toContain('delivery-bands');
  expect(stopped).not.toContain('60-79%');
  expect(stopped).toContain('2026-12-17 UTC');
});

it.each(['zh', 'en'] as const)('only shows report bands for an eligible received week in %s', (lang) => {
  const inbox: NonNullable<Pair['inbox']> = {
    decision: 'investigate_only', period, hasReports: true,
    shareByBand: { '20-39%': '60-79%', '40-59%': 'suppressed', suppressed: '0-19%' },
  };
  const html = panel({ ...receiver, inbox }, lang);
  for (const text of ['delivery-bands', '20-39%', '60-79%', '40-59%', '0-19%'])
    expect(html).toContain(text);
  expect(html).not.toContain('suppressed');
  expect(html).toContain(lang === 'zh' ? '占比隐藏' : 'Share hidden');
  expect(panel({ ...receiver, inbox: { ...inbox, period: null } }, lang)).not.toContain('delivery-bands');
  expect(panel({ ...receiver, inbox: { ...inbox, period: Number.MAX_SAFE_INTEGER } }, lang)).not.toContain('delivery-bands');
  expect(panel({ ...receiver, inbox: { ...inbox, hasReports: false } }, lang)).not.toContain('delivery-bands');
});

it.each(['zh', 'en'] as const)('shows transient receiver state without exposing stale inbox actions in %s', (lang) => {
  const html = render(h(ResearchDelivery, {
    status: { enabled: true, state: 'collecting', delivery: { ...receiver, inbox: undefined } },
    busy: true, activity: 'sync', change: vi.fn(),
  }), lang);
  expect(html).toContain(lang === 'zh' ? '正在收取周报' : 'Collecting reports');
  expect(html).toContain(lang === 'zh' ? '暂时无法读取收件箱' : 'Inbox temporarily unavailable');
  expect(html).toMatch(/data-research="sync"[^>]*disabled/);
  expect(html).toMatch(/data-research="delivery"[^>]*disabled/);
  expect(html).not.toContain('data-research="clear-inbox"');
});

it.each(['zh', 'en'] as const)('limits senders to their own handoff and hides occupied previews in %s', (lang) => {
  const sender = { ...receiver, role: 'sender' as const };
  const ready = panel(sender, lang, { state: 'ready' });
  expect(ready).toContain(lang === 'zh' ? '上期周报待交接' : 'awaiting delivery');
  expect(ready).not.toContain('data-research="sync"');
  expect(ready).not.toContain('data-research="inbox"');
  const sent = panel({ ...sender, state: 'sent', sentAt: checkedAt + 60000 }, lang, { state: 'exported' });
  expect(sent).toContain('2026-12-10 09:38 UTC');
  expect(sent).toContain(lang === 'zh' ? '已送达' : 'Delivered');
  expect(panel({ ...sender, state: 'retry' }, lang)).toContain(lang === 'zh' ? '自动重试' : 'retry automatically');
  for (const state of ['ready', 'exported'] as const) {
    const progress = render(h(ResearchProgress, {
      status: { enabled: true, state, delivery: sender }, busy: false, refresh: vi.fn(), save: vi.fn(),
    }), lang);
    expect(progress).not.toContain('data-research="preview"');
    expect(progress).not.toContain(lang === 'zh' ? '已另存' : 'Previous report saved');
  }
});
