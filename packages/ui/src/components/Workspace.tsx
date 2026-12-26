import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  FileClock,
  Layers,
  Archive,
  Box,
  Download,
  PanelLeft,
  Search,
  TriangleAlert,
  Puzzle,
  Cable,
  Plus,
  Server,
  Settings2,
  Stethoscope,
  Route,
  X,
} from 'lucide-react';
import dispatchArt from './dispatch.jpg';
import { QuickJump, type JumpItem } from './QuickJump';
import { auxiliaryRoles, isGroup } from '../orchestration';
import { DispatchLogo } from './DispatchLogo';
import { gatewayLabel } from '../gateway-state';
import { useI18n, type Lang } from '../i18n';
import type { Takeover, Routes } from '../api/client';

const navigation = [
  ['ecosystem', Cable, '客户端接入', 'Clients'],
  ['routing', Route, '模型编排', 'Model orchestration'],
  ['upstreams', Server, '供应商', 'Providers'],
  ['capabilities', Puzzle, '扩展能力', 'Capabilities'],
  ['inspector', FileClock, '请求与用量', 'Usage & logs'],
  ['settings', Settings2, '设置', 'Settings'],
] as const;
// Older tray links and diagnostics can still name the former groups page.
export type Page = (typeof navigation)[number][0] | 'orchestrator' | 'cc-switch' | 'client-manual';
export function Workspace({
  page,
  setPage,
  port, masthead = 'telemetry', telemetry,
  lang,
  issue,
  diagnose,
  children,
  mac,
  notice,
  feedback,
  hasUpdate,
  shortcuts,
}: {
  page: Page;
  setPage: (p: Page) => void;
  port?: number;
  masthead?: 'telemetry' | 'classic';
  telemetry?: {
    slotCount: number;
    bridgedClients?: number;
    recentTps?: number | null;
    recentMedianMs?: number | null;
    onOpenInspector?: () => void;
  };
  lang: Lang;
  issue: boolean;
  diagnose: () => void;
  children: ReactNode;
  mac: boolean;
  notice: ReactNode;
  feedback?: ReactNode;
  hasUpdate?: boolean;
  shortcuts?: {
    routes: Routes;
    jump: (id: string) => void;
    create: () => void;
    addProvider: () => void;
    settings: (tab: 'backups' | 'about') => void;
  };
}) {
  const zh = lang === 'zh',
    current = page === 'cc-switch' || page === 'client-manual' ? 'ecosystem'
      : page === 'orchestrator' ? 'routing' : page;
  const count = telemetry?.bridgedClients
    ? telemetry.bridgedClients + (zh ? ' 接入' : ' active')
    : telemetry?.slotCount ? telemetry.slotCount + (zh ? ' 槽位' : ' slots') : '';
  const metric = telemetry?.recentTps ? telemetry.recentTps.toFixed(1) + ' tok/s'
    : telemetry?.recentMedianMs != null ? telemetry.recentMedianMs + ' ms'
    : zh ? '网关在线' : 'Online';
  const signal = port ? [':' + port, count, metric].filter(Boolean).join(' · ')
    : zh ? '网关离线' : 'Offline';
  const item = navigation.find((x) => x[0] === current)!;
  const navigate = (id: Page) => {
    setPage(id);
  };
  const [searching, showSearch] = useState(false);
  const [compact, setCompact] = useState(false);
  const toggleRail = () => setCompact((value) => !value);
  useEffect(() => {
    const shortcut = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        e.repeat ||
        e.isComposing ||
        e.altKey ||
        e.shiftKey ||
        !(e.metaKey || e.ctrlKey)
      )
        return;
      if (document.querySelector('dialog[open], .modal-backdrop, [aria-modal=true]')) return;
      if (e.key.toLowerCase() === 'k') {
        e.preventDefault();
        showSearch(true);
      }
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, []);
  const pages = zh ? '页面' : 'Page';
  const action = zh ? '操作' : 'Action';
  const items = (): JumpItem[] => {
    const terms = {
      routing: '单模型 编排组 协同编排 多模型 模型网关 路由 模型路由 全部槽位 single model groups model gateway route mapping orchestrator model routing all slots',
      upstreams: 'api 服务商 provider endpoint 渠道 密钥 key',
      inspector: 'inspector 日志 logs history latency 费用 统计 请求记录 tokens 耗时 错误',
      capabilities: '思考 搜索 生图 reasoning search image',
      ecosystem: '接入 claude code codex gemini cli api 手动配置 manual 网关接管 gateway mode hermes pi kimi openclaw opencode grok copilot codebuddy workbuddy qoder zcode dsh omp mcode',
      settings: '外观 语言 通知 启动 language appearance theme notifications',
    };
    const links: JumpItem[] = navigation.map(([key, icon, cn, en]) => ({
      key,
      icon,
      label: zh ? cn : en,
      detail: pages,
      keywords: [cn, en, terms[key]].join(' '),
      run: () => navigate(key),
    }));
    links.push({
      key: 'cc-switch',
      icon: Cable,
      label: zh ? '导入到 CC Switch' : 'Import into CC Switch',
      detail: pages,
      keywords: 'ccswitch cc-switch 客户端接入 client import',
      run: () => setPage('cc-switch'),
    });
    if (port)
      links.push({
        key: 'health',
        icon: Stethoscope,
        label: zh ? '网关体检' : 'Health check',
        detail: action,
        keywords: '体检 健康 诊断 health diagnose',
        run: diagnose,
      });
    if (shortcuts) {
      const { routes, jump, settings, create, addProvider } = shortcuts;
      links.push(
        {
          key: 'new',
          icon: Plus,
          label: zh ? '新建槽位' : 'New slot',
          detail: action,
          keywords: '新增 添加 槽位 新建路由 new route new create slot orchestrator group 多模型 协同编排 模型编排组',
          run: create,
        },
        {
          key: 'add',
          icon: Server,
          label: zh ? '添加供应商' : 'Add provider',
          detail: action,
          keywords: 'provider 连接 api',
          run: addProvider,
        },
        {
          key: 'backups',
          icon: Archive,
          label: zh ? '配置与备份' : 'Config & backups',
          detail: pages,
          keywords: 'backup 还原 restore 备份',
          run: () => settings('backups'),
        },
        {
          key: 'about',
          icon: Download,
          label: zh ? '软件更新' : 'Software update',
          detail: pages,
          keywords: '版本 更新 update version',
          run: () => settings('about'),
        },
      );
      for (const slot of routes.slots)
        links.push({
          key: 'slot/' + slot.slotId,
          icon: isGroup(slot) ? Layers : Box,
          label: slot.displayName,
          detail: (zh ? '槽位 · ' : 'Slot · ') + slot.slotId,
          keywords: [
            'slot 槽位',
            slot.slotId,
            ...slot.targets.map((t) => t.model),
            ...(isGroup(slot) ? auxiliaryRoles(slot).map((r) => r.target.model) : []),
          ].join(' '),
          run: () => jump(slot.slotId),
        });
    }
    return links;
  };
  const main = useRef<HTMLElement>(null);
  useEffect(() => {
    main.current?.scrollTo(0, 0);
  }, [page]);
  const button = (key: Page) => {
    const [id, Icon, cn, en] = navigation.find(([target]) => target === key)!;
    return (
    <button
      key={id}
      type="button"
      data-page={id}
      aria-current={current === id ? 'page' : undefined}
      aria-label={
        id === 'settings' && hasUpdate
          ? zh
            ? cn + '，有新版本可用'
            : en + ', update available'
          : zh
            ? cn
            : en
      }
      title={zh ? cn : en}
      onClick={() => navigate(id)}
    >
      <Icon size={18} />
      <span className="nav-title">{zh ? cn : en}</span>
      {id === 'settings' && hasUpdate && (
        <span
          className="update-dot"
          aria-hidden="true"
          style={{
            marginLeft: 'auto',
            width: 7,
            height: 7,
            borderRadius: '50%',
            background: 'var(--accent)',
            boxShadow: '0 0 0 2px color-mix(in srgb, var(--accent) 25%, transparent)',
            flex: 'none',
          }}
        />
      )}
    </button>
    );
  };
  return (
    <div className={'workspace' + (mac ? ' mac' : '') + (compact ? ' rail-folded' : '')}>
      <aside className="rail">
        <div className="rail-brand drag-region">
          <DispatchLogo size={37} />
          <span>Dispatch</span>
        </div>
        <nav aria-label={zh ? '控制台' : 'Console'}>
          <small>{zh ? '工作区' : 'Workspace'}</small>
          {button('ecosystem')}
          {button('routing')}
          {button('upstreams')}
          {button('capabilities')}
          {button('inspector')}
          <div className="rail-space" />
          {port && (
            <button type="button" className="diag-trigger" aria-haspopup="dialog" title={zh ? '网关体检' : 'Health check'} onClick={diagnose}
              aria-label={issue ? (zh ? '网关体检，有待处理项' : 'Health, needs attention') : (zh ? '网关体检' : 'Health check')}>
              <Stethoscope size={16} />
              <span className="nav-title">{zh ? '网关体检' : 'Health check'}</span>
              {issue && <i aria-hidden="true" className="signal caution" />}
            </button>
          )}
          {button('settings')}
        </nav>
        <button type="button" className="rail-status" data-gateway="access" disabled={!port}
          aria-label={port ? (zh ? '本机网关在线，查看地址与密钥' : 'Gateway online, view endpoints and keys') : (zh ? '网关未连接' : 'Disconnected')}
          title={port ? (zh ? '查看地址与密钥' : 'View endpoints and keys') : (zh ? '网关未连接' : 'Disconnected')}
          onClick={() => setPage('client-manual')}>
          <i className={'signal ' + (!port ? 'inactive' : '')} aria-hidden="true" />
          <span>{port ? (zh ? '网关在线' : 'Online') : zh ? '网关未连接' : 'Disconnected'}</span>
        </button>
      </aside>
      <div className="workspace-body">
        <header className="deskbar drag-region">
          <div className="desk-identity">
            <button
              type="button"
              className="fold-rail"
              aria-expanded={!compact}
              aria-label={compact ? (zh ? '展开侧栏' : 'Expand sidebar') : zh ? '收起侧栏' : 'Collapse sidebar'}
              onClick={toggleRail}
            >
              <PanelLeft size={17} />
            </button>
            <div className="desk-heading">
              <h1>{zh ? item[2] : item[3]}</h1>
              <div className="desk-notice" role="status">{notice}</div>
            </div>
          </div>
          <div className="dispatch-masthead" data-masthead={masthead}>
            {masthead === 'classic' ? (
              <img src={dispatchArt} alt="" draggable={false} data-agent-banner="dispatch" />
            ) : (
              <button type="button" className="signal-capsule" data-telemetry-capsule
                title={signal + (zh ? ' · 打开检查器' : ' · Open inspector')}
                onClick={() => telemetry?.onOpenInspector ? telemetry.onOpenInspector() : navigate('inspector')}>
                <i className={'signal ' + (!port ? 'inactive' : '')} aria-hidden="true" />
                <span>{signal}</span>
              </button>
            )}
          </div>
          <div className="desk-utilities">
            <button
              type="button"
              className="jump-trigger"
              aria-label={zh ? '搜索与跳转' : 'Quick jump'}
              onClick={() => showSearch(true)}
              aria-keyshortcuts={mac ? 'Meta+k' : 'Control+k'}
              aria-haspopup="dialog"
            >
              <Search size={15} />
              <span>{zh ? '搜索与跳转' : 'Quick jump'}</span>
              <kbd>{mac ? '⌘ K' : 'Ctrl K'}</kbd>
            </button>
          </div>
        </header>
        <div className="workspace-feedback">{feedback}</div>
        <main ref={main}>
          <div className="desk-content">{children}</div>
        </main>
        {searching && <QuickJump items={items()} close={() => showSearch(false)} />}
      </div>
    </div>
  );
}

export function RouteHeader({ state, openBackups }: {
  state: Takeover | null;
  openBackups?: () => void;
}) {
  const zh = useI18n().lang === 'zh';
  if (!state?.configInvalid) return null;
  return (
        <div className="gateway-panel" data-bridge="attention" role="alert">
          <div className="gateway-info" data-attention>
            <h2 className="gateway-title">
              <TriangleAlert size={18} aria-hidden="true" />{gatewayLabel(state, zh ? 'zh' : 'en')}
            </h2>
            <small>{zh ? '请检查配置格式，或选择可用的备份。' : 'Check the configuration format or choose a valid backup.'}</small>
          </div>
          {openBackups && <button type="button" className="secondary-button bridge-action" onClick={openBackups}>
            {zh ? '查看备份' : 'View backups'}
          </button>}
        </div>
  );
}

export function Prompt({
  dismissible = true,
  title,
  close,
  children,
}: {
  dismissible?: boolean;
  title: string;
  close: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const { t } = useI18n();
  useEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={title}
      className="workspace-dialog"
      onCancel={event => { event.preventDefault(); if (dismissible) close(); }}
      onClick={(e) => {
        if (dismissible && e.target === e.currentTarget) close();
      }}
    >
      <section>
        <div className="routing-heading">
          <h2>{title}</h2>
          <button className="icon-button" disabled={!dismissible} aria-label={t.modal.close} onClick={close}>
            <X size={16} />
          </button>
        </div>
        {children}
      </section>
    </dialog>
  );
}
