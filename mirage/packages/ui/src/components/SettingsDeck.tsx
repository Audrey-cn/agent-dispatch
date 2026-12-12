import { installLabel, ReleaseHistory, UpdateNotes } from './UpdateDialogs';
import { Research, researchBridge } from './Research';
import { useEffect, useState, useRef } from 'react';
import {
  Archive,
  BookOpen,
  Download,
  Eye,
  Info,
  Network,
  Settings2,
  ShieldCheck,
  Upload,
} from 'lucide-react';
import type { useSoftwareUpdate } from '../useSoftwareUpdate';
import type { DesktopPrefs, Takeover } from '../api/client';
import { useI18n } from '../i18n.js';

export interface SettingsDeckProps {
  status: { host: string; port: number } | null;
  takeover: Takeover | null;
  preview: { before: unknown; after: unknown } | null;
  software: ReturnType<typeof useSoftwareUpdate>;
  hasUpdate: boolean;
  onSkip: () => void;
  onUpdateViewed: (version: string) => void;
  request?: 'backups' | 'about';
  onHandled: () => void;
  onPreviewSource: (source: string) => Promise<{ before: unknown; after: unknown }>;
  onRestore: (source: string) => Promise<void>;
  onExportBundle: () => Promise<void>;
  onImportBundle: (file: File) => Promise<void>;
  onOpenWelcome?: () => void;
  library?: React.ReactNode;
  appearance?: React.ReactNode;
  connectionBar: React.ReactNode;
}

type SettingsTab = 'home' | 'backups' | 'about' | 'connection' | 'privacy';

export default function SettingsDeck({
  status,
  takeover,
  preview,
  software,
  hasUpdate,
  onSkip,
  onUpdateViewed,
  request,
  onHandled,
  onPreviewSource,
  onRestore,
  onExportBundle,
  onImportBundle,
  onOpenWelcome,
  library,
  appearance,
  connectionBar,
}: SettingsDeckProps) {
  const { t, lang } = useI18n();
  const L = (zh: string, en: string) => (lang === 'zh' ? zh : en);
  const desktop = typeof window === 'undefined' ? undefined : window.mirageDesktop;
  const privacyTab = researchBridge(desktop) ? 'privacy' : 'about';
  const [version, setVersion] = useState('');
  const { update, phase, failure, busyUpdate, checkUpdate, getUpdate } = software;
  useEffect(() => {
    void desktop
      ?.version?.()
      .then(setVersion)
      .catch(() => {});
  }, [desktop]);
  const failureMessages: Record<string, string> = {
    check: L('无法检查更新，请重试。', 'Unable to check for updates. Try again.'),
    network: L(
      '无法连接 GitHub，请检查网络后重试。',
      'Cannot reach GitHub. Check your connection and retry.',
    ),
    timeout: L('连接 GitHub 超时，请稍后重试。', 'GitHub timed out. Try again later.'),
    service: L('GitHub 服务暂时不可用，请稍后重试。', 'GitHub is temporarily unavailable. Try again later.'),
    limit: L('GitHub 已限制请求频率，请稍后再检查。', 'GitHub rate limit reached. Check again later.'),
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
      '下载或校验未完成，请重新检查更新。',
      'Download or verification failed. Check for updates again.',
    ),
  };
  const [tab, setTab] = useState<SettingsTab>(request ?? (takeover?.configInvalid ? 'backups' : 'home'));
  useEffect(() => {
    if (tab === 'about' && update?.available) onUpdateViewed(update.latest);
  }, [tab, update, onUpdateViewed]);
  const [diff, setDiff] = useState<{ source: string; label: string; before: unknown; after: unknown }>();
  const [compareError, setCompareError] = useState(false);
  const [comparing, setComparing] = useState(false);
  const pane = useRef<HTMLDivElement>(null);
  const previous = useRef<SettingsTab>('home');
  const scroll = useRef(0);
  useEffect(() => {
    if (request) {
      setTab(request);
      onHandled();
    }
  }, [request, onHandled]);
  useEffect(() => {
    const main = pane.current?.closest('main');
    if (!main) return;
    if (previous.current === 'home' && tab !== 'home') scroll.current = main.scrollTop;
    if (previous.current !== tab)
      pane.current
        ?.querySelector<HTMLButtonElement>('[data-section="' + tab + '"]')
        ?.focus({ preventScroll: true });
    main.scrollTop = tab === 'home' ? scroll.current : 0;
    previous.current = tab;
  }, [tab]);
  async function compare(source: string, label: string) {
    setCompareError(false);
    setComparing(true);
    setDiff(undefined);
    try {
      const data = await onPreviewSource(source);
      setDiff({ ...data, source, label });
    } catch {
      setCompareError(true);
    } finally {
      setComparing(false);
    }
  }
  function restore(source: string, label: string) {
    if (
      window.confirm(
        L(
          '确认恢复「' + label + '」？写入前会备份当前配置，重启 Antigravity 后生效。',
          'Restore ' + label + '? A backup will be created first. Restart Antigravity to apply.',
        ),
      )
    )
      void onRestore(source);
  }
  const [desktopPrefs, setDesktopPrefs] = useState<DesktopPrefs>({
    autoLaunch: false,
    autoTakeoverOnLaunch: false,
    systemNotifications: true,
    autoCheckUpdates: true,
    autoDownload: true,
    updateReminders: true,
  });
  const [prefsError, setPrefsError] = useState(false);
  const [updating, setUpdating] = useState(false);
  const hasDesktopBridge = typeof window !== 'undefined' && Boolean(window.mirageDesktop?.getPrefs);

  useEffect(() => {
    if (!hasDesktopBridge) return;
    const refresh = () =>
      void window.mirageDesktop
        ?.getPrefs?.()
        .then(setDesktopPrefs)
        .catch(() => setPrefsError(true));
    refresh();
    return window.mirageDesktop?.onRefreshState?.(refresh);
  }, [hasDesktopBridge]);

  const toggleDesktopPref = async (key: keyof DesktopPrefs) => {
    if (!window.mirageDesktop?.setPrefs) return;
    if (updating) return;
    setUpdating(true);
    try {
      setDesktopPrefs(await window.mirageDesktop.setPrefs({ [key]: !desktopPrefs[key] }));
      setPrefsError(false);
    } catch {
      setPrefsError(true);
    } finally {
      setUpdating(false);
    }
  };

  const modeBadge = (mode?: 'official' | 'bridged' | 'external') => {
    if (mode === 'bridged')
      return <span className="mini-tag green">{L('Mirage 接管', 'Mirage Bridged')}</span>;
    if (mode === 'external')
      return <span className="mini-tag amber">{L('外部网关', 'External Gateway')}</span>;
    return <span className="mini-tag">{L('官方直连', 'Official Direct')}</span>;
  };

  const names = {
    home: L('通用', 'General'),
    backups: L('配置与备份', 'Configuration & backups'),
    connection: L('网关连接', 'Gateway connection'),
    privacy: L('隐私', 'Privacy'),
    about: L('关于与更新', 'About & updates'),
  };
  const sections = { home: Settings2, backups: Archive, connection: Network, privacy: ShieldCheck, about: Info };
  const hints = {
    home: L('外观、启动与通知', 'Appearance, startup and notifications'),
    backups: L('快照、恢复与迁移', 'Snapshots, restore and migration'),
    connection: status ? status.host + ':' + status.port : t.shell.gatewayOffline,
    privacy: L('本机模板研究与隐私声明', 'Local template study and privacy notice'),
    about: hasUpdate
      ? phase === 'ready'
        ? L('待安装', 'Ready to install')
        : L('有新版本', 'Update available')
      : version
        ? 'v' + version
        : 'Mirage',
  };
  const pref = (key: Exclude<keyof DesktopPrefs, 'skippedUpdateVersion'>, label: string, sub: string) => (
    <label className="setting-row">
      <span>
        {label}
        <small>{sub}</small>
      </span>
      <input
        type="checkbox"
        role="switch"
        data-pref={key}
        checked={key === 'systemNotifications' ? desktopPrefs[key] !== false : !!desktopPrefs[key]}
        disabled={
          !hasDesktopBridge ||
          updating ||
          ((key === 'autoDownload' || key === 'updateReminders') && !desktopPrefs.autoCheckUpdates)
        }
        onChange={() => void toggleDesktopPref(key)}
      />
    </label>
  );
  return (
    <div ref={pane} className="settings-page">
      <nav className="settings-nav route-tabs" aria-label={L('设置分区', 'Settings sections')}>
        {(Object.keys(sections) as SettingsTab[]).map((id) => {
          if (id === 'privacy' && privacyTab !== id) return null;
          const Icon = sections[id];
          return (
            <button
              key={id}
              data-section={id}
              onClick={() => setTab(id)}
              aria-pressed={tab === id}
              title={hints[id]}
            >
              <Icon size={15} />
              {names[id]}
              {id === 'about' && hasUpdate && <i className="signal" aria-label={hints.about} />}
            </button>
          );
        })}
      </nav>
      {prefsError && (
        <p role="alert" className="error">
          {L(
            '系统设置未同步，请检查登录项和数据目录权限后重试。',
            'Preferences could not be synchronized. Check login and data permissions.',
          )}
        </p>
      )}
      {tab === 'home' && (
        <>
          <h3>{L('界面', 'Interface')}</h3>
          {appearance}
          <h3>
            {L('启动与通知', 'Startup & notifications')}
            {!hasDesktopBridge && L(' · 仅桌面端', ' · Desktop only')}
          </h3>
          <div className="setting-block">
            {pref(
              'autoLaunch',
              L('登录时在后台启动', 'Start at login'),
              L('自动运行网关，不打开主窗口。', 'Run the gateway without opening a window.'),
            )}
            {pref(
              'autoTakeoverOnLaunch',
              L('启动时自动接管 Antigravity', 'Bridge Antigravity on launch'),
              L(
                '只接管官方直连，不覆盖第三方网关。',
                'Only applies to direct connections. Existing external gateways are preserved.',
              ),
            )}
            {pref(
              'systemNotifications',
              L('系统通知', 'System notifications'),
              L(
                '在后台提醒思考守护、生图、鉴权、额度或限流异常。',
                'Notify in the background about reasoning, image, access, quota and rate-limit issues.',
              ),
            )}
          </div>
          <div className="settings-links">
            <small className="settings-version">Mirage {version && 'v' + version}</small>
            {onOpenWelcome && (
              <button className="text-button" onClick={onOpenWelcome}>
                <BookOpen size={14} />
                <span>{L('新手导览', 'Quick guide')}</span>
              </button>
            )}
            <button className="text-button" onClick={() => setTab(privacyTab)}>
              <ShieldCheck size={14} />
              <span>{L('隐私与安全声明', 'Privacy & security')}</span>
            </button>
          </div>
        </>
      )}
      {tab === 'connection' && (
        <>
          <div className="settings-address">
            <Network size={17} />
            {names.connection}
            <code>{hints.connection}</code>
          </div>
          {connectionBar}
        </>
      )}
      {tab === 'about' && desktop?.checkUpdate && (
        <>
          <div className="panel update-panel">
            <div className="routing-heading">
              <strong>{L('软件更新', 'Software updates')}</strong>
              <span className="muted">{version && 'Mirage v' + version}</span>
            </div>
            {update?.available && (
              <div className="release-preview">
                <strong>
                  {update.skipped ? L('已忽略', 'Skipped') : L('新版本', 'New version')} v{update.latest}
                </strong>
                <UpdateNotes update={update} />
                {update.transfer === 'downloading' && (
                  <progress
                    aria-label={L('下载进度', 'Download progress')}
                    value={update.size ? (update.bytes ?? 0) : undefined}
                    max={update.size}
                  />
                )}
              </div>
            )}
            <div className="update-status" role={failure || update?.installFailed ? 'alert' : 'status'}>
              {failure
                ? (failureMessages[failure] ?? failureMessages.check)
                : phase === 'installFailed'
                  ? L(
                      '未能安装。请重试或从发布页手动下载。',
                      'Installation failed. Retry or download from the release page.',
                    )
                  : phase === 'queued'
                    ? L('已预约在请求结束后安装并重启。', 'Installation queued until requests finish.')
                    : phase === 'installing'
                      ? L('正在准备安装…', 'Preparing installation…')
                      : phase === 'ready'
                        ? update?.manual
                          ? L('已校验，请手动完成安装。', 'Verified. Finish installation manually.')
                          : L(
                              '已校验。安装时网关将短暂离线。',
                              'Verified. The gateway will briefly go offline.',
                            )
                        : phase === 'downloading'
                          ? L('下载并校验中', 'Downloading and verifying') +
                            ' · ' +
                            ((update?.bytes ?? 0) / 1048576).toFixed(1) +
                            ' MB' +
                            (update?.size ? ' / ' + (update.size / 1048576).toFixed(1) + ' MB' : '')
                          : phase === 'paused'
                            ? L('已暂停，将在网关空闲后续传。', 'Paused. Will resume when idle.')
                            : phase === 'waiting'
                              ? L('等待网关空闲三分钟后下载。', 'Waiting for three idle minutes.')
                              : update?.available
                                ? L('可手动下载并校验。', 'Available for manual download.')
                                : update
                                  ? L('已是最新版本', 'Up to date')
                                  : L('从 GitHub 检查正式版本。', 'Check stable releases on GitHub.')}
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
          <div className="setting-block update-preferences">
            {pref(
              'autoCheckUpdates',
              L('自动检查更新', 'Check for updates automatically'),
              L('启动时和运行期间定期检查正式版。', 'Check on launch and periodically while Mirage runs.'),
            )}
            {pref(
              'autoDownload',
              L('闲时自动下载', 'Download when idle'),
              L(
                '连续空闲三分钟后下载。新请求到来时暂停，安装前由你确认。',
                'Download after three idle minutes. Requests pause transfers. You decide when to install.',
              ),
            )}
            {pref(
              'updateReminders',
              L('新版本安装提醒', 'Update reminders'),
              L(
                '下载完成后提示安装。关闭自动下载时，在发现新版时提醒。',
                'Notify when ready to install, or when an update is found if automatic downloads are off.',
              ),
            )}
          </div>
          {prefsError && (
            <p role="alert">{L('无法保存更新偏好，请重试。', 'Could not save preferences. Try again.')}</p>
          )}
          <ReleaseHistory />
        </>
      )}

      {tab === 'backups' && (
        <div style={{ display: 'grid', gap: 12 }}>
          {library}
          <div className="panel" style={{ display: 'grid', gap: 10 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: 8,
              }}
            >
              <div>
                <strong style={{ fontSize: 13 }}>
                  {L('Antigravity 配置快照时间轴', 'Antigravity Config Backup Timeline')}
                </strong>
                <small className="muted">{takeover?.configPath || t.takeover.noPath}</small>
              </div>
              <div className="actions">
                <button
                  type="button"
                  className="secondary-button"
                  disabled={!takeover?.backups.some((b) => b.isBaseline)}
                  onClick={() => restore('baseline', t.takeover.baseline)}
                >
                  {t.takeover.restoreBaseline}
                </button>
                <button
                  type="button"
                  className="secondary-button"
                  disabled={takeover?.configInvalid}
                  onClick={() => {
                    if (
                      window.confirm(
                        L(
                          '将移除网关与自定义模型列表，保留当前配置备份。继续吗？',
                          'Remove the gateway and custom model list after backing up?',
                        ),
                      )
                    )
                      void onRestore('official');
                  }}
                >
                  {t.takeover.restoreOfficial}
                </button>
              </div>
            </div>

            {takeover?.backups.length ? (
              <div className="backup-list">
                {takeover.backups.map((b) => {
                  const title = b.isBaseline ? t.takeover.baseline : t.takeover.snapshot;
                  const time = new Date(b.createdAt).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US');
                  return (
                    <div className="backup-row" key={b.filename}>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <strong style={{ fontSize: 12 }}>{title}</strong>
                          {modeBadge(b.summary?.mode)}
                          {b.summary && (
                            <span className="count tabular-nums">
                              {L(
                                `${b.summary.modelCount} 个模型槽位`,
                                `${b.summary.modelCount} model slot(s)`,
                              )}
                            </span>
                          )}
                        </div>
                        <small className="muted" style={{ marginTop: 3 }}>
                          {time}
                          {b.summary?.gatewayUrl ? ` · ${b.summary.gatewayUrl}` : ''}
                        </small>
                      </div>
                      <div className="actions">
                        <button
                          type="button"
                          className="secondary-button"
                          style={{ padding: '5px 9px' }}
                          disabled={comparing}
                          onClick={() => void compare(b.filename, title + ' · ' + time)}
                        >
                          <Eye size={13} />
                          {L('对比差异', 'Compare')}
                        </button>
                        <button
                          type="button"
                          className="text-button"
                          onClick={() => restore(b.filename, title + ' · ' + time)}
                        >
                          {t.takeover.restore}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="muted" style={{ margin: 0 }}>
                {t.takeover.noBackups}
              </p>
            )}
          </div>

          {comparing && <p role="status">{L('正在对比…', 'Comparing…')}</p>}
          {compareError && (
            <p role="alert" className="error">
              {L('无法读取快照，请重试。', 'Unable to read this snapshot. Please retry.')}
            </p>
          )}
          {diff && (
            <div className="panel">
              <div className="work-label">
                <strong>{diff.label}</strong>
                <button className="text-button" onClick={() => setDiff(undefined)}>
                  {t.modal.close}
                </button>
              </div>
              <div className="diff">
                <div>
                  {L('当前磁盘配置', 'Current on disk')}
                  <pre>{JSON.stringify(diff.before, null, 2)}</pre>
                </div>
                <div>
                  {L('目标快照', 'Target snapshot')}
                  <pre>{JSON.stringify(diff.after, null, 2)}</pre>
                </div>
              </div>
              <button className="secondary-button" onClick={() => restore(diff.source, diff.label)}>
                {t.takeover.restore}
              </button>
            </div>
          )}
          <div className="panel" style={{ display: 'grid', gap: 10 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: 8,
              }}
            >
              <div>
                <strong style={{ fontSize: 13 }}>{L('脱敏配置迁移', 'Redacted Config Migration')}</strong>
                <small className="muted">
                  {L(
                    '跨设备导出/导入供应商骨架与槽位拓扑（绝不含明文密钥，本机已有密钥自动保留）',
                    'Export/import provider & slot topology across devices (zero raw keys; local keys preserved)',
                  )}
                </small>
              </div>
              <div className="actions">
                <button type="button" className="secondary-button" onClick={() => void onExportBundle()}>
                  <Download size={14} /> {L('导出脱敏 JSON', 'Export Redacted JSON')}
                </button>
                <label className="secondary-button" style={{ cursor: 'pointer' }}>
                  <Upload size={14} /> {L('导入配置 JSON', 'Import JSON')}
                  <input
                    type="file"
                    accept=".json,application/json"
                    style={{ display: 'none' }}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) void onImportBundle(f);
                      e.target.value = '';
                    }}
                  />
                </label>
              </div>
            </div>
          </div>

          <details className="disclosure">
            <summary>{L('接管预览（脱敏）', 'Takeover preview (redacted)')}</summary>
            <div className="disclosure-body">
              {preview ? (
                <div className="diff">
                  <div>
                    {L('当前磁盘配置', 'Current on disk')}
                    <pre>{JSON.stringify(preview.before, null, 2)}</pre>
                  </div>
                  <div>
                    {L('接管后配置', 'After takeover')}
                    <pre>{JSON.stringify(preview.after, null, 2)}</pre>
                  </div>
                </div>
              ) : (
                <small>{L('暂无预览', 'No preview available')}</small>
              )}
            </div>
          </details>
        </div>
      )}

      {tab === 'privacy' && <Research surface="settings" />}
      {tab === privacyTab && (
        <div className="panel" style={{ display: 'grid', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <ShieldCheck size={20} style={{ color: 'var(--ok)' }} />
            <div>
              <strong style={{ fontSize: 14 }}>Mirage (agy-mirage){version && ' · v' + version}</strong>
              <small className="muted">
                {L(
                  'Antigravity 专属全协议 GenAI 网关与热切换控制台',
                  'Universal GenAI Gateway & Hot-Switch Control Deck for Antigravity',
                )}
              </small>
            </div>
          </div>
          <div style={{ display: 'grid', gap: 6, fontSize: 12, color: 'var(--muted)', lineHeight: 1.7 }}>
            <div>
              •{' '}
              {L(
                '密钥和配置默认保存在本机 ~/.agy-mirage。发送请求时，网关会将请求内容和必要的鉴权信息发给你配置的上游服务。',
                'Keys and configuration are stored locally in ~/.agy-mirage by default. The gateway sends requests and required credentials to the upstream services you configure.',
              )}
            </div>
            <div>
              •{' '}
              {L(
                '配置安全承诺：首次接管前自动保存不可变初始基线快照（baseline-original.json），随时可一键无损还原官方直连或任意历史配置。',
                'Config Safety: Immutable baseline snapshot is saved before first takeover; one-click lossless restore anytime.',
              )}
            </div>
            <div>
              •{' '}
              {L(
                '网关监听：严格绑定 127.0.0.1 回环地址，不对外网暴露端口。',
                'Network Scope: Strictly bound to 127.0.0.1 loopback; never exposed to LAN or WAN.',
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
