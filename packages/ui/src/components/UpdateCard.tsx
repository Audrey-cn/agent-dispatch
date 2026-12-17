import { useEffect, useRef, type ReactNode } from 'react';
import type { DesktopPrefs } from '../api/client';
import { useLang } from '../i18n';
import type { useSoftwareUpdate } from '../useSoftwareUpdate';
import { installLabel, UpdateNotes } from './UpdateDialogs';
import './update-card.css';

type UpdatePreference = 'autoDownload' | 'autoCheckUpdates';
interface UpdateCardProps {
  version: string;
  software: ReturnType<typeof useSoftwareUpdate>;
  prefs: Pick<DesktopPrefs, UpdatePreference>;
  pref: (key: UpdatePreference, label: string, sub: string, compact: boolean) => ReactNode;
  onSkip: () => void;
  onUpdateViewed: (version: string) => void;
}

export function UpdateCard({ version, software, prefs, pref, onSkip, onUpdateViewed }: UpdateCardProps) {
  const lang = useLang();
  const L = (zh: string, en: string) => lang === 'zh' ? zh : en;
  const { update, phase, failure, busyUpdate, checkUpdate, getUpdate, noticeKey } = software;
  const header = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Visiting General alone must not dismiss a notice for an update below the fold.
    if (!noticeKey || !header.current) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting || entry.intersectionRatio < 0.5) return;
      observer.disconnect();
      onUpdateViewed(noticeKey);
    }, { threshold: 0.5 });
    observer.observe(header.current);
    return () => observer.disconnect();
  }, [noticeKey, onUpdateViewed]);

  const failureMessages: Record<string, string> = {
    check: L('无法检查更新，请重试。', 'Unable to check for updates. Try again.'),
    network: L(
      '无法连接 GitHub，请检查网络后重试。',
      'Cannot reach GitHub. Check your connection and retry.',
    ),
    timeout: L('连接 GitHub 超时，请稍后重试。', 'GitHub timed out. Try again later.'),
    service: L('GitHub 服务暂时不可用，请稍后重试。', 'GitHub is temporarily unavailable. Try again later.'),
    limit: L('GitHub 已限制请求频率，请稍后再检查。', 'GitHub rate limit reached. Check again later.'),
    cooldown: L('正在等待 GitHub 允许重试，请稍后再检查。', 'Waiting for GitHub’s retry window. Check again later.'),
    forbidden: L(
      '更新请求被拒绝（HTTP 403），请稍后重试。',
      'Update request denied (HTTP 403). Try again later.',
    ),
    http: L('GitHub 未返回正式版信息，请稍后重试。', 'GitHub did not return a release. Try again later.'),
    metadata: L(
      '正式版信息或安装文件不完整，请稍后再检查。',
      'Release details or files are incomplete. Check again later.',
    ),
    tls: L(
      '无法验证 GitHub 的安全连接，请检查系统时间与网络设置。',
      'Cannot verify the GitHub connection. Check the system clock and network settings.',
    ),
    download: L(
      '下载或校验未完成，请重新检查更新或手动下载。',
      'Download or verification failed. Check for updates again or download manually.',
    ),
    install: L(
      '无法确认安装状态，请先检查当前版本。',
      'Could not confirm installation. Check the installed version first.',
    ),
    cancel: L(
      '未能确认取消，更新可能仍在等待安装。请重试。',
      'Cancellation unconfirmed. The update may still be queued. Try again.',
    ),
  };
  function status() {
    if (failure) return Object.hasOwn(failureMessages, failure) ? failureMessages[failure] : failureMessages.check;
    switch (phase) {
      case 'installFailed':
        return L('安装未完成，请重试或从发布页手动下载。', 'Installation failed. Retry or download from the release page.');
      case 'queued':
        return L('请求结束后将安装并重启。', 'Installation queued until requests finish.');
      case 'installing':
        return L('正在准备安装…', 'Preparing installation…');
      case 'ready':
        return update?.manual
          ? L('安装包已校验，请手动安装。', 'Verified. Finish installation manually.')
          : L('安装包已校验。安装时网关将短暂离线。', 'Verified. The gateway will briefly go offline.');
      case 'downloading':
        return L('下载并校验中', 'Downloading and verifying') + ' · ' +
          ((update?.bytes ?? 0) / 1048576).toFixed(1) + ' MB' +
          (update?.size ? ' / ' + (update.size / 1048576).toFixed(1) + ' MB' : '');
      case 'paused':
        return L('下载已暂停，联网且网关空闲后继续。', 'Paused. Resumes when online and idle.');
      case 'waiting':
        return L('等待网关空闲三分钟后联网下载。', 'Waiting for a connection and three idle minutes.');
      default:
        if (update?.available) return L('可手动下载并校验。', 'Available for manual download.');
        return update && !software.busy ? L('已是最新版本', 'Up to date') : null;
    }
  }

  const message = status();
  const title = L('软件更新', 'Software updates');
  const upToDate = message && update && !update.available && !failure;
  const showReleaseLink = (failure || software.installIssue) && failure !== 'cancel';
  return (
    <section className="setting-block update-panel" data-settings-updates="" aria-label={title} tabIndex={-1}>
      <div className="update-main" ref={header}>
        <div>
          <div className="update-title">
            <strong>{title}</strong>
            {version && <span>Dispatch v{version}</span>}
            {upToDate && <span role="status">{message}</span>}
          </div>
          {message && !upToDate && (
            <div className="update-status" role={failure || software.installIssue ? 'alert' : 'status'}>
              {message}
              {showReleaseLink && (
                <a href="https://github.com/Audrey-cn/agent-dispatch/releases/latest" target="_blank" rel="noreferrer">
                  {L('打开 GitHub 发布页', 'Open GitHub releases')}
                </a>
              )}
            </div>
          )}
          {update?.available && (
            <div className="update-candidate">
              <details key={update.latest}>
                <summary>
                  {update.skipped ? L('已忽略', 'Skipped') : L('新版本', 'New version')} v{update.latest}
                  {L(' · 查看说明', ' · Release notes')}
                </summary>
                <UpdateNotes update={update} />
              </details>
              {phase === 'downloading' && (
                <progress
                  aria-label={L('下载进度', 'Download progress')}
                  value={update.size ? (update.bytes ?? 0) : undefined}
                  max={update.size}
                />
              )}
            </div>
          )}
        </div>
        <div className="update-buttons">
          {update?.available && !update.skipped && !update.queued && (
            <button className="text-button" disabled={!!update.installing} onClick={onSkip}>
              {L('忽略此版本', 'Skip this version')}
            </button>
          )}
          <button
            className="secondary-button check-update"
            disabled={busyUpdate || update?.queued}
            onClick={checkUpdate}
          >
            {software.busy ? L('处理中…', 'Working…') : L('检查更新', 'Check for updates')}
          </button>
          {update?.available && (
            <button
              className="primary-button download-update"
              disabled={busyUpdate}
              onClick={update.queued ? software.cancelUpdate : getUpdate}
            >
              {update.queued
                ? L('取消等待', 'Cancel queued update')
                : update.installing
                  ? L('准备安装…', 'Preparing…')
                  : update.ready
                    ? installLabel(update, lang === 'zh')
                    : phase === 'downloading'
                      ? L('下载中…', 'Downloading…')
                      : L('立即下载', 'Download now')}
            </button>
          )}
        </div>
      </div>
      <div className="update-options">
        {pref(
          'autoCheckUpdates',
          L('自动检查更新', 'Check automatically'),
          !prefs.autoCheckUpdates
            ? L('已暂停自动下载和提醒。', 'Automatic downloads and reminders are paused.')
            : prefs.autoDownload
              ? L('定期检查，安装包校验通过后提醒。', 'Check periodically and notify when the download is verified.')
              : L('有新版本时仅提醒，不自动下载。', 'Notify when an update is available without downloading it.'),
          true,
        )}
        {pref(
          'autoDownload',
          L('闲时下载，手动安装', 'Download when idle, install manually'),
          prefs.autoCheckUpdates
            ? L('网关空闲三分钟后自动下载，收到新请求时暂停。关闭后仅提醒。', 'Automatic downloads start after three idle minutes and pause on new requests. Turn off for reminders only.')
            : L('请先开启自动检查更新。', 'Enable automatic update checks first.'),
          true,
        )}
      </div>
    </section>
  );
}
