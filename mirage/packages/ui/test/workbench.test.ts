import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { Workspace, RouteHeader } from '../src/components/Workspace';
import { recentMedian } from '../src/components/RouteWorkbench';
import { I18nContext } from '../src/i18n';
import type { Slot, RecordEntry, Takeover } from '../src/api/client';

const slot = { slotId: 'chat', targets: [{ upstreamId: 'a', model: 'x' }] } as Slot;
const now = Date.parse('2026-01-01T00:00:00Z');
function record(ttfbMs: number, delta = 0, changes: Partial<RecordEntry> = {}) {
  return {
    slotId: 'chat',
    upstreamId: 'a',
    targetModel: 'x',
    timestamp: new Date(now + delta).toISOString(),
    statusCode: 200,
    ttfbMs,
    ...changes,
  } as RecordEntry;
}
it('shows a median only for recent successful requests to the selected target', () => {
  const excluded = [
    record(40, -300001),
    record(1, 1),
    record(1, 0, { statusCode: 503 }),
    record(1, 0, { upstreamId: 'b' }),
    record(1, 0, { targetModel: 'old' }),
    record(1, 0, { slotId: 'other' }),
  ];
  expect(recentMedian(excluded, slot, now)).toBeNull();
  expect(recentMedian([...excluded, record(20, -300000), record(10)], slot, now)).toBe(15);
  expect(recentMedian([record(100), record(0), record(12)], slot, now)).toBe(12);
});
const noop = () => {};
it.each(['en', 'zh'] as const)('keeps routing, health and recovery visible in %s', (lang) => {
  const header = h(RouteHeader, {
    state: { configInvalid: true } as Takeover,
    openBackups: noop,
  });
  const html = renderToStaticMarkup(
    h(
      I18nContext.Provider,
      { value: lang },
      h(Workspace, {
        page: 'orchestrator',
        slotCount: 0,
        setPage: noop,
        port: 1234,
        lang,
        issue: true,
        diagnose: noop,
        children: header,
        mac: false,
        notice: null,
      }),
    ),
  );
  for (const page of ['routing', 'upstreams', 'capabilities', 'ecosystem', 'inspector', 'settings'])
    expect(html).toContain('data-page="' + page + '"');
  expect(html).toContain('data-page="routing" aria-current="page"');
  expect(html).not.toContain('tray-trigger');
  expect(html).not.toContain('class="language"');
  // Section navigation has its own segmented control above the routing workspace.
  const main = html.slice(html.indexOf('<main'));
  expect(main).toContain('gateway-panel');
  expect(main).not.toContain('route-tabs');
  expect(html.match(/data-section-page="[^"]+"/g)).toEqual(['data-section-page="routing"', 'data-section-page="capabilities"']);
  expect(html.slice(0,html.indexOf('</aside>'))).toContain('data-page="upstreams"');
  expect(html).toContain('data-connect-clients');
  expect(html).not.toContain('new-route');
  expect(html).toContain('bridge-action"');
  expect(html).toContain(lang === 'zh' ? '查看备份' : 'View backups');
  for (const name of lang === 'zh'
    ? ['体检', '配置文件损坏', '模型编排', '全部槽位', '扩展能力']
    : ['Health', 'Invalid configuration', 'Model orchestration', 'All slots', 'Capabilities'])
    expect(html).toContain(name);
});

import { NoticeBar } from '../src/components/NoticeBar';
it('renders only the leading notice, with access to other pending items', () => {
  const html = renderToStaticMarkup(
    h(NoticeBar, {
      children: [h('div', { key: 'offline' }, 'Reconnecting'), h('div', { key: 'restart' }, 'Restart now')],
    }),
  );
  expect(html).toContain('Reconnecting');
  expect(html).not.toContain('Restart now');
  expect(html).toContain('data-count="2"');
  expect(html).toContain('notice-next');
});

it.each(['zh','en'] as const)('routes client actions to a single destination in %s', lang => {
  const html = renderToStaticMarkup(h(Workspace, {
    page:'routing', slotCount: 3, setPage:noop, port:18765, issue:false, lang,
    diagnose:noop, mac:true, notice:null, children: null,
  }));
  const status = html.match(/<button [^>]*data-gateway="access".*?<\/button>/)?.[0] ?? '';
  expect(status).toContain(lang === 'zh' ? '网关在线' : 'Online');
  expect(status).toContain(lang === 'zh' ? '查看地址与密钥' : 'View endpoints and keys');
  expect(status).not.toMatch(/18765|<small/);
  const toolbar = html.slice(html.indexOf('route-toolbar'), html.indexOf('<main'));
  expect(toolbar).toContain(lang === 'zh' ? '接入客户端' : 'Connect clients');
  expect(toolbar).toContain('<span>3</span>');
  expect(toolbar).not.toMatch(/Antigravity|data-bridge|connection-chip|new-route/);
});

it.each(['en', 'zh'] as const)('keeps the portrait and global actions separate from section controls in %s', lang => {
  for (const page of ['dispatch', 'queue', 'dispatch-tools', 'routing', 'upstreams', 'capabilities',
    'ecosystem', 'cc-switch', 'client-manual', 'inspector', 'settings'] as const) {
    const html = renderToStaticMarkup(h(Workspace, {
      page, desktop:true, setPage:noop, port:1234, lang, issue:false, diagnose:noop, children:null, mac:true, notice:null,
    }));
    const bar = html.slice(html.indexOf('<header'), html.indexOf('</header>'));
    expect(bar.match(/data-agent-banner="dispatch"/g)).toHaveLength(1);
    expect(bar).toContain('<h1>');
    expect(bar).toContain('class="jump-trigger"');
    expect(bar).not.toContain('class="diag-trigger"');
    expect(html.slice(0,html.indexOf('</aside>'))).toContain('class="diag-trigger"');
    expect(bar).not.toContain('data-section-page');
    if (['dispatch', 'queue', 'dispatch-tools', 'routing', 'capabilities'].includes(page)) {
      expect(html.slice(html.indexOf('</header>'), html.indexOf('<main'))).toContain('data-section-page="' + page + '"');
    }
  }
});
