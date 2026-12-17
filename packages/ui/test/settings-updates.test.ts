import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { updateErrorKind } from '../../../apps/desktop/src/update-retry';
import { UpdateCheckError } from '../../../apps/desktop/src/updates';
import type { UpdateState } from '../src/api/client';
import { AppNotices } from '../src/components/AppNotices';
import SettingsDeck from '../src/components/SettingsDeck';
import { I18nContext, type Lang } from '../src/i18n';
import { updateFeedback, useSoftwareUpdate } from '../src/useSoftwareUpdate';

const noop = () => {};
const available = { latest: '1.2.3', available: true };
const ready = { ...available, ready: true };
const checkUpdate = vi.fn();
const downloadUpdate = vi.fn();
const installUpdate = vi.fn();

function General({ update, error }: { update: UpdateState | null; error?: string }) {
  const software = useSoftwareUpdate(update);
  return h(SettingsDeck, {
    request: 'about',
    status: null,
    takeover: null,
    preview: null,
    hasUpdate: !!update?.available,
    onHandled: noop,
    onUpdateViewed: noop,
    onSkip: noop,
    onOpenWelcome: noop,
    connectionBar: null,
    onPreviewSource: async () => ({ before: {}, after: {} }),
    onRestore: async () => {},
    onImportBundle: async () => {},
    onExportBundle: async () => {},
    software: error ? { ...software, ...updateFeedback(update, { snapshot: update, kind: error }) } : software,
  });
}

function render(update: UpdateState | null, lang: Lang = 'zh', error?: string) {
  vi.stubGlobal('window', { dispatchDesktop: { checkUpdate, downloadUpdate, installUpdate, getPrefs: noop } });
  return renderToStaticMarkup(h(I18nContext.Provider, { value: lang }, h(General, { update, error })));
}

afterEach(() => {
  vi.unstubAllGlobals();
  expect(checkUpdate).not.toHaveBeenCalled();
  expect(downloadUpdate).not.toHaveBeenCalled();
  expect(installUpdate).not.toHaveBeenCalled();
});

it('routes the existing update shortcut to one compact card at the end of General', () => {
  const html = render(null);
  expect(html).toMatch(/data-section="home" aria-pressed="true"/);
  expect(html).not.toMatch(/data-section="about"|release-history|更新记录|download-update/);
  expect(html.match(/data-settings-updates/g)).toHaveLength(1);
  const controls = ['settings-links', 'check-update', 'data-pref="autoCheckUpdates"', 'data-pref="autoDownload"'];
  const positions = controls.map((key) => html.indexOf(key));
  expect(positions[0]).toBeGreaterThan(0);
  expect(positions).toEqual([...positions].sort((a, b) => a - b));
  expect(html).toContain('闲时下载，手动安装');
  expect(html).not.toMatch(/updateReminders|新版本安装提醒|update-status|update-candidate/);
  const panel = html.slice(html.indexOf('data-settings-updates'), html.indexOf('</section>',html.indexOf('data-settings-updates')));
  expect(panel.match(/role="switch"/g)).toHaveLength(2);
  expect(panel).not.toContain('<small>');
  expect(panel).toMatch(/data-pref="autoCheckUpdates" checked/);
  expect(panel).toMatch(/data-pref="autoDownload" checked/);
  expect(render(null,'en')).not.toContain('Update reminders');
  const current = render({ latest:'1.0.0',available:false });
  expect(current).toContain('已是最新版本');
  expect(current).not.toMatch(/update-status|update-candidate/);
});

it('keeps new-release notes folded and exposes download only until the package is ready', () => {
  const html = render({ ...available, notes: { zh: ['亮点'], en: ['Highlight'] } });
  expect(html).toContain('<details><summary>新版本 v1.2.3');
  expect(html).toContain('亮点');
  expect(html).toContain('立即下载');
  expect(html).not.toContain('立即安装并重启');
  expect(render({ ...available, skipped: true })).toContain('已忽略 v1.2.3');
});

it('retains progress, idle waiting, pauses and recoverable failures', () => {
  const progress = render({ ...available, transfer: 'downloading', bytes: 524288, size: 1048576 });
  expect(progress).toContain('0.5 MB / 1.0 MB');
  expect(progress).toContain('<progress');
  expect(progress).toMatch(/check-update" disabled/);
  expect(progress).toMatch(/download-update" disabled/);
  expect(render({ ...available, transfer: 'waiting' })).toContain('等待网关空闲');
  expect(render({ ...available, transfer: 'paused' })).toContain('下载已暂停');
  expect(render({ ...available, transfer: 'failed' })).toContain('role="alert"');
  expect(render({ ...ready, installFailed: true })).toContain('安装未完成');
});

it('separates verified, manual-only, active and queued installations in both languages', () => {
  expect(render(ready)).toContain('立即安装并重启');
  expect(render({ ...ready, manual: true })).toContain('显示安装包');
  expect(render({ ...ready, active: true })).toContain('请求结束后安装并重启');
  const queued = render({ ...ready, active: true, queued: true }, 'en');
  expect(queued).toContain('Cancel queued update');
  expect(queued).toMatch(/check-update" disabled/);
  expect(queued).not.toContain('Skip this version');
  expect(render({ ...ready, installing: true })).toMatch(/download-update" disabled/);
});

it('distinguishes a denied update request from rate limiting and offers only the official release page', () => {
  const current = { latest: '1.0.3', available: false };
  for (const lang of ['zh', 'en'] as const) {
    const limited = render(current, lang, updateErrorKind(new UpdateCheckError('limit', 'HTTP_403')));
    const denied = render(current, lang, updateErrorKind(new UpdateCheckError('http', 'HTTP_403')));
    const cooldown = render(current, lang, updateErrorKind(new UpdateCheckError('limit', 'COOLDOWN')));
    expect(limited).toMatch(/限制请求频率|rate limit/);
    expect(cooldown).toMatch(/等待 GitHub|retry window/);
    expect(cooldown).not.toMatch(/限制请求频率|rate limit|403/);
    expect(denied).toContain('HTTP 403');
    expect(denied).not.toMatch(/限制请求频率|rate limit/);
    for (const html of [limited, denied, cooldown]) {
      expect(html).toContain('role="alert"');
      expect(html).toContain('href="https://github.com/Audrey-cn/agent-dispatch/releases/latest" target="_blank" rel="noreferrer"');
      expect(html).not.toMatch(/已是最新版本|Up to date|download-update/);
    }
  }
  expect(render(null, 'zh', 'private upstream response')).not.toContain('private upstream response');
  expect(render(null, 'en', '__proto__')).toContain('Unable to check for updates');
  expect(render(current)).not.toContain('打开 GitHub 发布页');
});

it('clears the stale check failure on a same-version success without clearing a new transfer failure', () => {
  const issue = { snapshot: ready, kind: 'limit' };
  expect(updateFeedback(ready, issue).failure).toBe('limit');
  expect(updateFeedback({ ...ready }, issue)).toMatchObject({ failure: '', phase: 'ready' });
  expect(updateFeedback({ ...available, transfer: 'failed' }, issue).failure).toBe('download');
});

it('keeps cancellation and installation errors separate from download errors', () => {
  const queued = render({ ...ready, queued: true }, 'zh', 'cancel');
  expect(queued).toContain('未能确认取消');
  expect(queued).toContain('取消等待');
  expect(queued).not.toMatch(/下载或校验未完成|打开 GitHub 发布页/);
  expect(render(ready, 'en', 'install')).toContain('Could not confirm installation');
  expect(render({ ...available, installFailed: true })).toContain('立即下载');
  expect(render({ ...ready, installFailed: true })).toContain('立即安装并重启');
  const retry = render({ ...ready, installFailed: true, queued: true });
  expect(retry).toContain('取消等待');
  expect(retry).not.toContain('安装未完成');
});

it('surfaces installation failure after leaving the dialog, even when that version was already seen', () => {
  const update = { ...ready, installFailed: true };
  function Notices({ seen }: { seen: string }) {
    return h(AppNotices, {
      page: 'routing', failure: '', toastEl: null, takeover: null, refresh: async () => {}, offline: false,
      setDecision: noop, lowBalance: '', showBalances: noop, muteBalance: noop, requestFailure: null,
      inspectRequest: noop, configure: noop, setRequestFailure: noop, setPage: noop, thoughtAlert: null,
      setThoughtAlert: noop, setInspectId: noop, imageAlert: null, setImageAlert: noop, openImage: noop,
      hasPendingUpdate: false, availableUpdate: update, seenUpdate: seen, setSeenUpdate: noop,
      software: useSoftwareUpdate(update), skipUpdate: async () => {}, requestSettings: noop,
    });
  }
  const html = renderToStaticMarkup(h(Notices, { seen: update.latest }));
  expect(html).toContain('安装未完成');
  expect(html).toContain('查看详情');
  expect(html).not.toContain('忽略此版本');
  expect(renderToStaticMarkup(h(Notices, { seen: updateFeedback(update).noticeKey }))).toBe('');
});
