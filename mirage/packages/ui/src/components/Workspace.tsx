import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  FileClock,
  SlidersHorizontal,
  ListChecks,
  Workflow,
  Link2,
  ChevronDown,
  RotateCcw,
  Unplug,
  Archive,
  Box,
  Download,
  Layers,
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
import dispatchArt from '../../../../../docs/assets/dispatch.jpg';
import { QuickJump, type JumpItem } from './QuickJump';
import { auxiliaryRoles, isGroup } from '../orchestration';
import { MirageLogo } from './MirageLogo';
import { gatewayHost, gatewayLabel } from '../gateway-state';
import { useI18n, type Lang } from '../i18n';
import type { Takeover, Routes } from '../api/client';

const navigation = [
  ['ecosystem', Cable, '客户端接入', 'Clients'],
  ['routing', Route, '模型路由', 'Model routing'],
  ['upstreams', Server, '供应商', 'Providers'],
  ['capabilities', Puzzle, '扩展能力', 'Capabilities'],
  ['inspector', FileClock, '请求与用量', 'Usage & logs'],
  ['home', Workflow, 'Agent 调度', 'Agent Dispatch'],
  ['queue', ListChecks, '任务与验收', 'Tasks & review'],
  ['dispatch-tools', Box, '调度工具', 'Tools'],
  ['dispatch', SlidersHorizontal, '手动调试', 'Manual test'],
  ['settings', Settings2, '设置', 'Settings'],
] as const;
export type Page = (typeof navigation)[number][0] | 'orchestrator' | 'cc-switch' | 'client-manual';
type BridgeControl = {
  state: Takeover;
  toggle: () => void;
  busy: boolean;
  routes: Routes;
};

export function Workspace({
  bridge,
  page,
  setPage,
  port,
  lang,
  issue,
  diagnose,
  children,
  mac,
  notice,
  feedback,
  hasUpdate,
  desktop,
  shortcuts,
}: {
  bridge?: BridgeControl;
  page: Page;
  setPage: (p: Page) => void;
  port?: number;
  lang: Lang;
  issue: boolean;
  diagnose: () => void;
  children: ReactNode;
  mac: boolean;
  notice: ReactNode;
  feedback?: ReactNode;
  hasUpdate?: boolean;
  desktop?: boolean;
  shortcuts?: {
    routes: Routes;
    jump: (id: string) => void;
    create: () => void;
    addProvider: () => void;
    settings: (tab: 'backups' | 'about') => void;
  };
}) {
  const zh = lang === 'zh',
    current = page === 'orchestrator' ? 'routing' : page === 'cc-switch' || page === 'client-manual' ? 'ecosystem' : page;
  const group = ['dispatch','queue','dispatch-tools'].includes(current) ? 'home' :
    ['upstreams','capabilities'].includes(current) ? 'routing' : current;
  const childrenOf: Page[] = group === 'home' ? ['home','queue','dispatch-tools'] :
    group === 'routing' ? ['routing','upstreams','capabilities'] : [];
  const item = navigation.find((x) => x[0] === group)!;
  const visible = ([id]: (typeof navigation)[number]) => !['home', 'dispatch', 'queue', 'dispatch-tools'].includes(id) || desktop || page === id;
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
      home: 'overview dashboard 总览 工作台 无头 调度 开关 headless dispatch',
      queue: 'execution history queue jobs 审批 验收 运行 取消 队列 任务历史',
      routing: 'route mapping 路由',
      upstreams: 'api 服务商 provider endpoint 渠道 密钥 key',
      inspector: 'inspector 日志 logs history latency 费用 统计 请求记录 tokens 耗时 错误',
      'dispatch-tools': 'demo doctor supervisor 演练 委派 终端 命令 工具 CLI 重试 预算 恢复',
      dispatch: 'agent dispatch 需求 目标 材料 条件 格式 新建任务 调度 计数 JSON 摘要 验收 count lines summarize review',
      capabilities: '思考 搜索 生图 reasoning search image',
      ecosystem: '接入 claude code codex gemini cli api 手动配置 manual 接管 hermes pi kimi openclaw opencode grok copilot codebuddy workbuddy qoder zcode dsh omp mcode',
      settings: '外观 语言 通知 启动 language appearance theme notifications',
    };
    const links: JumpItem[] = navigation.filter(visible).map(([key, icon, cn, en]) => ({
      key,
      icon,
      label: zh ? cn : en,
      detail: pages,
      keywords: [cn, en, terms[key]].join(' '),
      run: () => setPage(key),
    }));
    links.splice(links.findIndex(item => item.key === 'routing') + 1, 0, {
      key: 'orchestrator',
      icon: Layers,
      label: zh ? '协同编排' : 'Orchestration',
      detail: pages,
      keywords: 'orchestrator group 多模型 协同编排',
      run: () => setPage('orchestrator'),
    });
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
          keywords: '新增 添加 槽位 新建路由 new route new create slot',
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
      aria-current={group === id ? 'page' : undefined}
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
      onClick={() => setPage(id)}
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
          <MirageLogo size={37} />
          <span>Mirage</span>
        </div>
        <nav aria-label={zh ? '控制台' : 'Console'}>
          <small>{zh ? '工作区' : 'Workspace'}</small>
          {button('ecosystem')}
          {button('routing')}
          {button('inspector')}
          {desktop && button('home')}
          <div className="rail-space" />
          {port && (
            <button type="button" className="diag-trigger" aria-haspopup="dialog" title={zh ? '体检' : 'Health'} onClick={diagnose}
              aria-label={issue ? (zh ? '体检，有待处理项' : 'Health, needs attention') : (zh ? '体检' : 'Health')}>
              <Stethoscope size={16} />
              <span className="nav-title">{zh ? '体检' : 'Health'}</span>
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
          {port && <small>:{port}</small>}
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
          <div className="dispatch-masthead" aria-hidden="true">
            <img src={dispatchArt} alt="" draggable={false} data-agent-banner="dispatch" />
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
        {childrenOf.length > 0 && (
          <div className="desk-context">
            <div className="desk-sections route-tabs" role="group" aria-label={zh ? item[2] : item[3]}>
              {childrenOf.map(id => {
                const [, Icon, cn, en] = navigation.find(([key]) => key === id)!;
                return (
                  <button key={id} type="button" data-section-page={id} data-page={id === group ? undefined : id}
                    aria-current={id === current ? 'page' : undefined} onClick={() => setPage(id)}>
                    <Icon size={15} />
                    {id === 'home' ? (zh ? '调度概览' : 'Overview') : id === 'routing' ? (zh ? '路由配置' : 'Routes') : (zh ? cn : en)}
                  </button>
                );
              })}
            </div>
            {group === 'home' && <button type="button" className="text-button dispatch-manual-link"
              data-page="dispatch" data-section-page="dispatch" data-home-action="create"
              aria-current={current === 'dispatch' ? 'page' : undefined} onClick={() => setPage('dispatch')}>
              <SlidersHorizontal size={14}/>{zh ? '手动调试' : 'Manual test'}
            </button>}
            {bridge && !bridge.state.configInvalid && (bridge.state.status === 'missing' || bridge.state.status === 'unmanaged') &&
              <button className="bridge-review bridge-action" type="button" data-bridge="off"
                disabled={bridge.busy} onClick={bridge.toggle} aria-haspopup="dialog"
                title={[gatewayLabel(bridge.state,lang),gatewayHost(bridge.state)].filter(Boolean).join(' · ')}>
                <Unplug size={14}/>{zh ? '接入 Antigravity…' : 'Connect Antigravity…'}
              </button>}
            {bridge?.state.status === 'external_drift' && !bridge.state.configInvalid &&
              <button type="button" className="bridge-review" data-bridge="review" disabled={bridge.busy}
                onClick={bridge.toggle} aria-haspopup="dialog" title={zh ? 'Antigravity 配置与上次接管时不同，点击核对' : 'Review external changes to Antigravity'}>
                <i className="signal caution" aria-hidden="true"/><span>Antigravity</span>{zh ? '核对变更' : 'Review changes'}
              </button>}
            {bridge?.state.status === 'bridged' && !bridge.state.configInvalid && (
              <BridgeMenu bridge={bridge} zh={zh} />
            )}
          </div>
        )}
        <div className="workspace-feedback">{feedback}</div>
        <main ref={main}>
          <div className="desk-content">{children}</div>
        </main>
        {searching && <QuickJump items={items()} close={() => showSearch(false)} />}
      </div>
    </div>
  );
}

function BridgeMenu({ bridge, zh }: { bridge: BridgeControl; zh: boolean }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    window.addEventListener('pointerdown', outside);
    return () => window.removeEventListener('pointerdown', outside);
  }, [open]);
  const { state, toggle, busy, routes } = bridge;
  const slot = routes.slots.find((x) => x.slotId === routes.defaultSlotId);
  return (
    <div
      ref={root}
      className="bridge-menu"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && open) {
          e.preventDefault();
          setOpen(false);
          trigger.current?.focus();
        }
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
      }}
    >
      <button
        type="button"
        ref={trigger}
        className="connection-chip"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Link2 size={15} />
        {zh ? '已接管 Antigravity' : 'Antigravity connected'}
        <ChevronDown size={13} />
      </button>
      {open && (
        <div className="connection-drop">
          <b>Antigravity</b>
          <span>
            {zh ? '默认槽位' : 'Default slot'}
            <strong title={slot?.displayName}>{slot?.displayName || '—'}</strong>
          </span>
          <span>
            {zh ? '当前网关' : 'Gateway'}
            <strong>{gatewayHost(state) || '—'}</strong>
          </span>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setOpen(false);
              trigger.current?.focus();
              toggle();
            }}
            className="end-bridge"
          >
            <RotateCcw size={15} />
            {zh ? '恢复配置…' : 'Restore configuration…'}
          </button>
        </div>
      )}
    </div>
  );
}

export function RouteHeader({
  state,
  openBackups,
  routes,
  groups,
  hasProviders = true,
  change,
  create,
}: {
  state: Takeover | null;
  openBackups?: () => void;
  routes: Routes;
  groups: boolean;
  hasProviders?: boolean;
  change: (v: boolean) => void;
  create: () => void;
}) {
  const zh = useI18n().lang === 'zh';
  const count = routes.slots.filter((s) => s.kind === 'orchestrator' || s.synergy?.enabled).length;
  return (
    <>
      {state?.configInvalid && (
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
      )}
      <div className="route-toolbar">
        <div className="route-tabs" role="group" aria-label={zh ? '路由视图' : 'Route views'}>
          <button aria-pressed={!groups} onClick={() => change(false)}>
            {zh ? '全部槽位' : 'All slots'} <span>{routes.slots.length}</span>
          </button>
          <button aria-pressed={groups} onClick={() => change(true)}>
            {zh ? '协同编排' : 'Orchestration'} <span>{count}</span>
          </button>
        </div>
        <button className="primary-button new-route" onClick={create}>
          <Plus size={16} />
          {!hasProviders
            ? zh
              ? '添加供应商'
              : 'Add provider'
            : groups
              ? zh
                ? '新建编排'
                : 'New group'
              : zh
                ? '新建槽位'
                : 'New slot'}
        </button>
      </div>
    </>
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
