import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  FileClock,
  SlidersHorizontal,
  ListChecks,
  Workflow,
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
  Terminal,
  Route,
  X,
} from 'lucide-react';
import dispatchArt from '../../../../../docs/assets/dispatch.jpg';
import { QuickJump, type JumpItem } from './QuickJump';
import { DispatchCommandsModal } from './DispatchCommandsModal';
import { auxiliaryRoles, isGroup } from '../orchestration';
import { MirageLogo } from './MirageLogo';
import { gatewayLabel } from '../gateway-state';
import { useI18n, type Lang } from '../i18n';
import type { DispatchAPI, Takeover, Routes } from '../api/client';

const navigation = [
  ['ecosystem', Cable, '客户端接入', 'Clients'],
  ['routing', Route, '模型编排', 'Model orchestration'],
  ['upstreams', Server, '供应商', 'Providers'],
  ['capabilities', Puzzle, '扩展能力', 'Capabilities'],
  ['inspector', FileClock, '请求与用量', 'Usage & logs'],
  ['home', Workflow, 'Agent 调度', 'Agent Dispatch'],
  ['dispatch-pool', Layers, '调度资源池', 'Dispatch pool'],
  ['queue', ListChecks, '任务日志', 'Task logs'],
  ['dispatch', SlidersHorizontal, '手动调试', 'Manual test'],
  ['settings', Settings2, '设置', 'Settings'],
] as const;
export type Page = (typeof navigation)[number][0] | 'orchestrator' | 'cc-switch' | 'client-manual' | 'dispatch-tools';
export function Workspace({
  slotCount,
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
  dispatch,
  shortcuts,
}: {
  slotCount?: number;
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
  dispatch?: {
    api: DispatchAPI;
    open: boolean;
    show: (open:boolean)=>void;
    select: (target:'review'|'queue'|'problems'|'create'|'example'|'tools')=>void;
  };
  shortcuts?: {
    routes: Routes;
    jump: (id: string) => void;
    create: () => void;
    addProvider: () => void;
    settings: (tab: 'backups' | 'about') => void;
  };
}) {
  const zh = lang === 'zh',
    current = page === 'orchestrator' ? 'routing' : page === 'cc-switch' || page === 'client-manual' ? 'ecosystem' : page === 'dispatch-tools' ? 'home' : page;
  const group = ['home', 'dispatch-pool', 'queue', 'dispatch'].includes(current) ? 'home' :
    current === 'capabilities' ? 'routing' : current;
  const childrenOf: Page[] = group === 'home' ? ['home', 'dispatch-pool', 'queue'] :
    group === 'routing' ? ['routing', 'capabilities'] : [];
  const item = navigation.find((x) => x[0] === group)!;
  const visible = ([id]: (typeof navigation)[number]) => !['home', 'dispatch-pool', 'queue', 'dispatch'].includes(id) || desktop || page === id;
  const [waiting, setWaiting] = useState<number>();
  const [commandsOpen, setCommandsOpen] = useState(false);
  const api = dispatch?.api;
  useEffect(() => {
    if (!dispatch) return;
    const launch = () => {
      setPage('home');
    };
    window.addEventListener('mirage-connect-agent', launch);
    return () => window.removeEventListener('mirage-connect-agent', launch);
  }, [dispatch, setPage]);
  useEffect(() => {
    if (!api) return;
    let invalid = false;
    let timer: number;
    let version = 0;
    let inflight = false;
    let queued = false;
    const update = () => {
      if (inflight) { queued = true; return; }
      inflight = true;
      const current = ++version;
      void api.overview().then(value => {
        if (!invalid && version === current) setWaiting(value.waiting);
      }, () => { if (!invalid && version === current) setWaiting(undefined); })
        .finally(() => {
          inflight = false;
          if (!invalid && queued) { queued = false; update(); }
        });
    };
    const visible = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') update();
    };
    const unsubscribe = api.onChange(() => {
      window.clearTimeout(timer);
      timer = window.setTimeout(update, 180);
    });
    window.addEventListener('focus', visible);
    // Pool jobs are written outside Electron IPC; a visible low-frequency poll keeps the badge current.
    const poll = window.setInterval(visible, 4000);
    document.addEventListener('visibilitychange', visible);
    update();
    return () => {
      invalid = true;
      window.clearTimeout(timer);
      window.clearInterval(poll);
      window.removeEventListener('focus', visible);
      document.removeEventListener('visibilitychange', visible);
      unsubscribe();
    };
  }, [api]);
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
      home: 'overview dashboard 总览 工作台 无头 调度 开关 接入权限 验证 headless dispatch verify 安装',
      'dispatch-pool': 'pool agents models 调度资源池 模型资源池 资源池 模型库 本机 勾选 claude codex 策略 adaptive vision',
      queue: 'execution history queue jobs logs report 日志 报告 审批 验收 运行 取消 队列 任务历史 优化',
      routing: 'route mapping 路由 模型路由 全部槽位 model routing all slots',
      upstreams: 'api 服务商 provider endpoint 渠道 密钥 key',
      inspector: 'inspector 日志 logs history latency 费用 统计 请求记录 tokens 耗时 错误',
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
      aria-current={group === id ? 'page' : undefined}
      aria-label={
        id === 'home' && waiting ? (zh ? cn+'，'+waiting+' 项待验收' : en+', '+waiting+' awaiting review') :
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
      {id === 'home' && !!waiting && <i aria-hidden="true" data-review-dot className="signal caution"/>}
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
          {button('upstreams')}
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
          <div className={group === 'routing' ? 'desk-context route-toolbar' : 'desk-context'}>
            <div className="desk-sections route-tabs" role="group" aria-label={zh ? item[2] : item[3]}>
              {childrenOf.map(id => {
                const [, Icon, cn, en] = navigation.find(([key]) => key === id)!;
                const count = id === 'routing' ? slotCount : undefined;
                return (
                  <button key={id} type="button" data-section-page={id} data-page={id === group ? undefined : id}
                    aria-current={id === current ? 'page' : undefined} onClick={() => setPage(id)}>
                    <Icon size={15} />
                    {id === 'routing'
                      ? (zh ? '全部槽位' : 'All slots')
                      : id === 'home'
                        ? (zh ? '调度中心' : 'Dispatch hub')
                        : (zh ? cn : en)}
                    {count !== undefined && <span>{count}</span>}
                    {id === 'queue' && !!waiting && <i aria-hidden="true" data-review-dot className="signal caution" style={{ marginLeft: 4 }} />}
                  </button>
                );
              })}
            </div>
            {group === 'home' && <button type="button" className="text-button dispatch-manual-link"
              data-home-action="commands" aria-haspopup="dialog" onClick={() => setCommandsOpen(true)}>
              <Terminal size={14}/>{zh ? '命令参考' : 'CLI reference'}
            </button>}
            {group === 'routing' && <div className="model-actions">
              <button type="button" className="secondary-button connect-clients" data-connect-clients
                onClick={() => setPage('ecosystem')}>
                <Cable size={16}/>{zh ? '接入客户端' : 'Connect clients'}
              </button>
            </div>}
          </div>
        )}
        <div className="workspace-feedback">{feedback}</div>
        <main ref={main}>
          <div className="desk-content">{children}</div>
        </main>
        {searching && <QuickJump items={items()} close={() => showSearch(false)} />}
        {commandsOpen && <DispatchCommandsModal close={() => setCommandsOpen(false)} />}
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
