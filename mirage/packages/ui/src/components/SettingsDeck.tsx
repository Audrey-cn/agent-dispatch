import { UpdateCard } from './UpdateCard';
import { Research } from './Research';
import { useEffect, useState, useRef } from 'react';
import {
  Archive,
  BookOpen,
  Download,
  Eye,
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

type SettingsTab = 'home' | 'backups' | 'connection' | 'privacy';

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
  const [version, setVersion] = useState('');
  useEffect(() => {
    void desktop
      ?.version?.()
      .then(setVersion)
      .catch(() => {});
  }, [desktop]);
  const [tab, setTab] = useState<SettingsTab>(() =>
    request === 'about' ? 'home' : request ?? (takeover?.configInvalid ? 'backups' : 'home'),
  );
  const [diff, setDiff] = useState<{ source: string; label: string; before: unknown; after: unknown }>();
  const [compareError, setCompareError] = useState(false);
  const [comparing, setComparing] = useState(false);
  const pane = useRef<HTMLDivElement>(null);
  const previous = useRef<SettingsTab>('home');
  const scroll = useRef(0);
  useEffect(() => {
    if (!request) return;
    const destination = request === 'about' ? 'home' : request;
    if (tab !== destination) {
      setTab(destination);
      return;
    }
    if (request === 'backups') {
      onHandled();
      return;
    }
    // Menu and update notices still target "about". Wait for the workspace to reset page scroll.
    const frame = requestAnimationFrame(() => {
      const card = pane.current?.querySelector<HTMLElement>('[data-settings-updates]');
      card?.scrollIntoView({ block: 'nearest' });
      card?.focus({ preventScroll: true });
      onHandled();
    });
    return () => cancelAnimationFrame(frame);
  }, [request, tab, onHandled]);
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
  }, [hasDesktopBridge, takeover?.currentSha256]);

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
  };
  const sections = { home: Settings2, backups: Archive, connection: Network, privacy: ShieldCheck };
  const hints = {
    home: hasUpdate
      ? software.phase === 'ready' ? L('待安装', 'Ready to install') : L('有新版本', 'Update available')
      : L('外观、启动、通知与更新', 'Appearance, startup, notifications and updates'),
    backups: L('快照、恢复与迁移', 'Snapshots, restore and migration'),
    connection: status ? status.host + ':' + status.port : t.shell.gatewayOffline,
    privacy: L('本机模板研究与隐私声明', 'Local template study and privacy notice'),
  };
  const pref = (
    key: Exclude<keyof DesktopPrefs, 'skippedUpdateVersion'>, label: string, sub: string, compact = false,
  ) => (
    <label className="setting-row" title={compact ? sub : undefined}>
      <span>
        {label}
        {!compact && <small>{sub}</small>}
      </span>
      <input
        type="checkbox"
        role="switch"
        aria-description={compact ? sub : undefined}
        data-pref={key}
        checked={key === 'systemNotifications' ? desktopPrefs[key] !== false : !!desktopPrefs[key]}
        disabled={
          !hasDesktopBridge ||
          updating ||
          (key === 'autoDownload' && !desktopPrefs.autoCheckUpdates)
        }
        onChange={() => void toggleDesktopPref(key)}
      />
    </label>
  );
  return (
    <div ref={pane} className="settings-page">
      <nav className="settings-nav route-tabs" aria-label={L('设置分区', 'Settings sections')}>
        {(Object.keys(sections) as SettingsTab[]).map((id) => {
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
              {id === 'home' && hasUpdate && <i className="signal" aria-label={hints.home} />}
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
            {hasDesktopBridge && (
              <label className="setting-row">
                <span>
                  {L('启动默认首页', 'Default start page')}
                  <small>
                    {L(
                      '按你的高频用途选择打开窗口后首先展示的核心模块。',
                      'Choose which core workspace opens first when launching Mirage.',
                    )}
                  </small>
                </span>
                <select
                  value={desktopPrefs.startPage ?? 'auto'}
                  disabled={updating}
                  onChange={(e) => {
                    const nextPage = e.target.value as 'auto' | 'home' | 'ecosystem';
                    if (nextPage === 'auto') localStorage.removeItem('mirage-start-page');
                    else localStorage.setItem('mirage-start-page', nextPage);
                    setUpdating(true);
                    void window.mirageDesktop
                      ?.setPrefs?.({ startPage: nextPage })
                      .then((saved) => setDesktopPrefs(saved))
                      .catch(() => setPrefsError(true))
                      .finally(() => setUpdating(false));
                  }}
                >
                  <option value="auto">{L('自动（跟随引导选择）', 'Auto (from onboarding)')}</option>
                  <option value="home">{L('Agent 调度中心', 'Agent Dispatch')}</option>
                  <option value="ecosystem">{L('客户端接入（模型网关）', 'Client Proxy')}</option>
                </select>
              </label>
            )}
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
            {!desktop?.checkUpdate && <small className="settings-version">Mirage {version && 'v' + version}</small>}
            {onOpenWelcome && (
              <button className="text-button" onClick={onOpenWelcome}>
                <BookOpen size={14} />
                <span>{L('新手导览', 'Quick guide')}</span>
              </button>
            )}
            <button className="text-button" onClick={() => setTab('privacy')}>
              <ShieldCheck size={14} />
              <span>{L('隐私与安全声明', 'Privacy & security')}</span>
            </button>
          </div>
          {desktop?.checkUpdate && (
            <UpdateCard
              software={software}
              version={version}
              prefs={desktopPrefs}
              pref={pref}
              onSkip={onSkip}
              onUpdateViewed={onUpdateViewed}
            />
          )}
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
                  data-bridge="settings-official"
                  disabled={!takeover?.configExists || takeover.configInvalid}
                  onClick={() => void onRestore('official')}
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
      {tab === 'privacy' && (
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
