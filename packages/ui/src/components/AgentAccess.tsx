import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight, ChevronDown, CircleAlert, Ellipsis, Search, Layers, LayoutGrid, LoaderCircle,
  RefreshCw, RotateCcw, ShieldCheck, Terminal,
} from 'lucide-react';
import { CLAUDE_DESKTOP_LIMIT } from '../../../core/src/config/agent-models';
import { clientModelDisplayName, discoverableSlots } from '../../../core/src/sanitizer/effort';
import type {
  DispatchAdminClient, ClaudeModelTiers, AgentAPI, AgentId, AgentInfo, AgentIssue, AgentPlan, AgentRequest, AgentResult, Routes, Takeover,
} from '../api/client';
import { useLang } from '../i18n';
import { Prompt } from './Workspace';
import { AgentList, canManageDefault, isRowSurface } from './AgentList';
import { AgentLogo, AgentPoster } from './AgentPoster';
import './agent-access.css';

export type AgentBridge = { restart?: () => void; state: Takeover; toggle: () => void; busy: boolean; refresh: () => void };
type Action = 'add' | 'takeover' | 'restore' | 'launch' | 'forget';
type Operation = { action: Action; targets: AgentInfo[]; skipped?: AgentInfo[]; fullRestore?: boolean };
type Outcome = { results: AgentResult[]; action: Action; conflicts: AgentInfo[] };
type Props = { client?: DispatchAdminClient; setupQoder?: (agent: AgentInfo) => void; onConnected?: (active: boolean) => void; openRoutes?: () => void; configure?: () => void; hasProviders?: boolean; api: AgentAPI; routes: Routes; bridge?: AgentBridge; manual: () => void; ccSwitch: () => void };
const active = (a: AgentInfo) => a.state === 'managed' || a.state === 'added';
const writing = (action: Action) => action === 'takeover' || action === 'add';
const issues: Record<AgentIssue, [string, string]> = {
  conflict: ['已有设置与接管方式冲突，请检查配置。', 'Check for incompatible settings before switching.'],
  unsupported: ['此配置暂不支持自动修改。', 'Automatic setup does not support this configuration.'],
  unsafe: ['文件或目录不符合安全要求。', 'File or directory safety checks failed.'],
  changed: ['配置已变更，请刷新并核对外部修改。', 'Configuration changed. Refresh and review external edits.'],
  invalid: ['无法识别当前配置，请检查格式。', 'Check the current configuration format.'],
  missing: ['未找到客户端或配置。', 'Client or configuration not found.'],
  permission: ['无权访问所需文件。', 'File access denied.'],
  revoked: ['独立密钥已撤销，请重新签发或恢复配置。', 'Key revoked. Issue a new one or restore the original configuration.'],
  failed: ['未完成操作，请刷新后核对。', 'Operation incomplete. Refresh to check the current state.'],
  interrupted: ['上次操作中断，请检查配置。', 'Previous operation interrupted. Check the configuration.'],
  busy: ['正在处理其他操作，请稍后重试。', 'Another operation is in progress. Try again shortly.'],
  expired: ['预览已过期，请重新预览。', 'Preview expired. Start a new preview.'],
  unavailable: ['槽位或网关地址已变更，请重新选择。', 'The slot or gateway changed. Choose a slot again.'],
};
function issueLabel(issue: AgentIssue | undefined, zh: boolean) {
  return (issues[issue ?? 'failed'] ?? issues.failed)[zh ? 0 : 1];
}
function needsReview(a: AgentInfo) {
  return a.state === 'conflict' || (a.state === 'managed' && !canManageDefault(a)) ||
    (!!a.issue && (active(a) || (a.issue !== 'missing' && a.issue !== 'unsupported')));
}

export function agentStatus(a: AgentInfo, zh: boolean) {
  if (a.state === 'conflict') return zh ? '待核对' : 'Review needed';
  if (a.issue === 'revoked') return zh ? '密钥已撤销' : 'Key revoked';
  if (needsReview(a)) return zh ? '需处理' : 'Needs attention';
  if (a.id === 'antigravity' && active(a)) return zh ? '已接管' : 'Bridged';
  if (active(a)) {
    const mode = a.state === 'added' ? (zh ? '已添加' : 'Added') : (zh ? '已接管' : 'Managed');
    return mode + (a.verified ? (zh ? ' · 已验证' : ' · Verified') : '');
  }
  if (!a.detected) return zh ? '未检测到' : 'Not detected';
  if (a.issue === 'unsupported') return zh ? '配置不支持' : 'Unsupported';
  if (a.state === 'assisted') return zh ? '需手动设置' : 'Manual setup';
  if (!canManageDefault(a)) return zh ? '未添加' : 'Not added';
  return zh ? '未接管' : 'Not managed';
}

export function batchTargets(items: AgentInfo[], action: 'takeover' | 'restore') {
  return items.filter(a => a.id !== 'antigravity' && canManageDefault(a) && !a.issue && a.actions.includes(action) &&
    (action === 'restore' ? a.state === 'managed' : a.detected && a.state === 'off'));
}

export function agentModels(routes: Routes) {
  return discoverableSlots(routes.slots).groups.flatMap(({ slot, ids }) => ids.map(id => ({
    id, displayName: clientModelDisplayName(slot, id), label: slot.displayName === id ? id : slot.displayName + ' · ' + id,
    preferred: slot.slotId === routes.defaultSlotId,
  })));
}

function bridgeInfo(state: Takeover, sandbox: boolean): AgentInfo {
  const invalid = state.configInvalid;
  const conflict = state.status === 'external_drift' || invalid;
  return {
    id: 'antigravity', name: 'Antigravity', kind: 'desktop', detected: state.configExists,
    state: conflict ? 'conflict' : state.status === 'bridged' ? 'managed' : 'off',
    issue: invalid ? 'invalid' : conflict ? 'conflict' : undefined,
    actions: [], files: [],
    hint: sandbox
      ? { zh: '隔离模式不修改 Antigravity。', en: 'Antigravity cannot be changed in this sandbox.' }
      : { zh: '使用独立的网关确认与恢复流程，接入全部槽位，不参与批量操作。',
        en: 'Uses its own bridge and restore flow with all slots. Excluded from batch changes.' },
  };
}

function primaryAction(a: AgentInfo): Action | undefined {
  if (needsReview(a) || a.state === 'assisted' || a.issue) return;
  if (canManageDefault(a)) {
    if (a.state === 'managed') return a.actions.includes('restore') ? 'restore' : undefined;
    // Old add-only registrations keep their model and key until an explicit switch.
    return a.detected && a.actions.includes('takeover') ? 'takeover' : undefined;
  }
  if (active(a)) return a.actions.includes('restore') ? 'restore' : undefined;
  return a.detected && a.actions.includes('add') ? 'add' : undefined;
}

function clientHint(a: AgentInfo, lang: 'zh' | 'en') {
  const zh = lang === 'zh';
  if (canManageDefault(a)) {
    if (a.id === 'codex') return zh
      ? 'CLI 和桌面端共用配置，原登录保持不变。重新打开客户端并新建会话，项目配置可能覆盖默认选择。'
      : 'CLI and desktop share settings. Your login is preserved. Reopen the client and start a new session. Project settings may override the default.';
    if (a.id === 'claude-desktop') return zh
      ? '先退出 Claude Desktop。接管后按槽位名称选模型，网关别名用于转发。'
      : 'Quit Claude Desktop before switching. Pick a slot by name. Dispatch routes it through a gateway alias.';
    if (a.id === 'copilot') return zh
      ? '使用默认目录的 BYOK 配置，重启后用 /model 核对 dispatch/primary。启动参数和环境变量可能覆盖默认模型。'
      : 'Uses the default BYOK folder. Restart and check dispatch/primary in /model. Flags or environment settings may override the default.';
    if (a.id === 'codebuddy') return zh
      ? '设置用户级默认模型。重启后用 /model 确认，项目配置可能覆盖选择。'
      : 'Sets the user default. Restart and confirm with /model. Project settings can override it.';
  }
  return a.hint?.[lang];
}

function actionTitle(action: Action, zh: boolean, undo = false) {
  if (undo && action === 'restore') return zh ? '撤销添加' : 'Undo addition';
  switch (action) {
    case 'add': return zh ? '仅添加' : 'Add only';
    case 'takeover': return zh ? '接管' : 'Take over';
    case 'restore': return zh ? '还原配置' : 'Restore settings';
    case 'launch': return zh ? '临时启动' : 'Temporary launch';
    case 'forget': return zh ? '忘记管理' : 'Forget client';
  }
}

// The candidates on the list are a preview request. Only the returned plan determines the write count.
export function BatchControls({ managed, remaining, disabled, needsSetup, preview }: {
  managed: number; remaining: number; disabled: boolean; needsSetup: boolean; preview: (restore: boolean) => void;
}) {
  const zh = useLang() === 'zh';
  if (!managed && !remaining) return null;
  return <div className="agent-batch-actions">
    {remaining > 0 && <button type="button" data-agent="batch-connect" className="text-button"
      aria-haspopup="dialog" disabled={disabled || needsSetup} onClick={() => preview(false)}>
      <Layers size={14}/>{zh ? '预览接管 ' + remaining + ' 个' : 'Preview setup (' + remaining + ')'}
    </button>}
    {managed > 0 && <button type="button" data-agent="restore-all" className="text-button"
      aria-haspopup="dialog" disabled={disabled} onClick={() => preview(true)}>
      <RotateCcw size={14}/>{zh ? '预览恢复 ' + managed + ' 个' : 'Preview restore (' + managed + ')'}
    </button>}
  </div>;
}

export function confirmLabel(action: Action, zh: boolean, count?: number) {
  if (action === 'forget') return zh ? '确认忘记' : 'Forget client';
  if (action === 'launch') return zh ? '启动客户端' : 'Launch client';
  if (count === undefined || action === 'add') return actionTitle(action, zh);
  if (!count) return zh ? '无可应用项' : 'No eligible clients';
  if (zh) return (action === 'restore' ? '恢复 ' : '接管 ') + count + ' 个客户端';
  return (action === 'restore' ? 'Restore ' : 'Connect ') + count + (count === 1 ? ' client' : ' clients');
}

export function GatewaySwitch({ name, managed, disabled, hint, change }: {
  name: string; managed: boolean; disabled: boolean; hint?: string; change: () => void;
}) {
  const zh = useLang() === 'zh';
  const label = name + (zh ? ' · 网关接管' : ' · Gateway takeover');
  const action = managed ? (zh ? '关闭接管并还原配置' : 'Restore settings') : (zh ? '接管' : 'Take over');
  return <button type="button" className="pill-switch agent-gateway" data-agent="gateway" role="switch"
    aria-label={label} aria-checked={managed} aria-haspopup="dialog" disabled={disabled}
    title={disabled && hint ? hint : action + ' · ' + name} onClick={change}/>;
}

export function AgentAccess({ client, api, routes, bridge, manual, ccSwitch, setupQoder, configure, onConnected, openRoutes, hasProviders }: Props) {
  const zh = useLang() === 'zh';
  const [items, setItems] = useState<AgentInfo[]>();
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [applied, setApplied] = useState<Outcome>();
  const [search, setSearch] = useState('');
  const [focused, focus] = useState<AgentId>();
  const [details, setDetails] = useState<AgentInfo>();
  const [operation, setOperation] = useState<Operation>();
  const [saving, setSaving] = useState(false);
  const applying = useRef(false);
  const generation = useRef(0);
  const invalidate = useCallback(() => { generation.current++; }, []);
  const refresh = useCallback(async () => {
    if (applying.current) return;
    const rev = ++generation.current;
    setLoading(true);
    try {
      const rows = await api.list();
      if (rev !== generation.current) return;
      const clients = rows.filter(a => a.id !== 'antigravity');
      setItems(clients);
      onConnected?.(clients.some(a => !needsReview(a) && (a.state === 'managed' || (a.state === 'added' && a.verified))));
      setFailed(false);
    } catch {
      if (rev === generation.current) {
        setFailed(true);
        onConnected?.(false);
      }
    } finally { if (rev === generation.current) setLoading(false); }
  }, [api, onConnected]);
  useEffect(() => {
    void refresh();
    return invalidate;
  }, [refresh, invalidate]);
  useEffect(() => {
    if (operation || details || saving) return;
    const onFocus = () => void refresh();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [refresh, operation, details, saving]);

  const busy = loading || saving || !!bridge?.busy;
  const needsSetup = !!configure && (!agentModels(routes).length || hasProviders === false);
  const all = [...(bridge ? [bridgeInfo(bridge.state, api.sandbox)] : []), ...(items ?? [])];
  const filter = search.trim().toLowerCase();
  const off = batchTargets(all, 'takeover');
  const on = batchTargets(all, 'restore');
  const begin = (a: AgentInfo, action: Action, fullRestore?: boolean) => {
    setDetails(undefined);
    setOperation({ action, targets: [a], fullRestore });
  };
  const batch = (restore: boolean) => {
    const targets = restore ? on : off;
    if (busy || failed || filter || !targets.length) return;
    setOperation({ action: restore ? 'restore' : 'takeover', targets,
      skipped: all.filter(a => a.id !== 'antigravity' && canManageDefault(a) && !targets.includes(a)) });
  };
  const apply = async (id: string, action: Action) => {
    if (applying.current || !operation) return;
    applying.current = true;
    const rev = ++generation.current;
    setSaving(true);
    setApplied(undefined);
    setOperation(undefined);
    const report = (results: AgentResult[]) => {
      if (rev !== generation.current) return;
      // A new key must not inherit the old key's verification if the follow-up listing fails.
      const changed = new Set(results.filter(r => r.ok).map(r => r.id));
      if (changed.size) {
        setItems(rows => rows?.map(a => changed.has(a.id) && a.verified ? { ...a, verified: false } : a));
        focus(current => current && changed.has(current) ? undefined : current);
      }
      setApplied({ results, action, conflicts: operation.skipped?.filter(needsReview) ?? [] });
    };
    try { report(await api.apply(id)); }
    catch { report([]); }
    finally {
      applying.current = false;
      if (rev === generation.current) {
        setSaving(false);
        void refresh();
      }
    }
  };
  const row = (a: AgentInfo, pin?: React.ReactNode) => {
    const primary = primaryAction(a);
    const showDetails = () => {
      if (a.state === 'assisted' && a.id.startsWith('qoder') && setupQoder) setupQoder(a);
      else setDetails(a);
    };
    const antigravity = a.id === 'antigravity';
    const automatic = canManageDefault(a);
    const stale = !antigravity && failed;
    const review = needsReview(a);
    const bridgeReview = antigravity && bridge?.state.status === 'external_drift' && !bridge.state.configInvalid;
    const disabled = busy || (needsSetup && a.state !== 'managed') || (antigravity ? api.sandbox : !primary || failed);
    const kind = a.kind === 'shared' ? (zh ? '桌面与 CLI 共用' : 'Desktop & CLI') :
      a.kind === 'desktop' ? (zh ? '桌面端' : 'Desktop') : (zh ? '命令行' : 'CLI');
    const model = !stale && a.model && (a.allSlots
      ? (zh ? '全部槽位' : 'All slots')
      : a.model);
    const note = antigravity ? (zh ? '独立管理 · 全部槽位' : 'Separate bridge · All slots')
      : !stale && a.state === 'added' ? (zh ? '默认不变' : 'Default unchanged') : undefined;
    const status = stale ? (zh ? '状态未知' : 'Unknown') : agentStatus(a, zh);
    const expanded = focused === a.id;
    const toggleHint = () => focus(expanded ? undefined : a.id);
    const undo = a.state === 'added' && a.actions.includes('restore');
    const hintId = 'agent-hint-' + a.id;
    const hint = clientHint(a, zh ? 'zh' : 'en');
    const changed = !api.sandbox && !stale && !review && !a.verified && applied?.action !== 'forget' &&
      applied?.action !== 'launch' && applied?.results.some(r => r.ok && r.id === a.id);
    const step = changed && applied && clientStep(a, applied.action, zh);
    const selector = !automatic && a.state === 'added' && !a.verified;
    const showSwitch = automatic && !review && !stale && (antigravity || !!primary);
    const sub =
      a.state === 'added' ? status :
      a.state === 'managed' ? (a.verified ? status : a.model || (zh ? '全部槽位' : 'All slots')) : undefined;
    const description = (showSwitch ? [kind, sub] : [kind, note, model]).filter(Boolean).join(' · ');
    const undoButton = <button type="button" data-agent="setup" data-agent-action="undo"
      className={automatic ? 'agent-inline' : 'agent-setup'} disabled={busy || failed} aria-haspopup="dialog"
      aria-label={(zh ? '撤销添加 ' : 'Undo addition of ') + a.name} onClick={() => begin(a, 'restore')}>
      {zh ? '撤销添加' : 'Undo'}
    </button>;
    return <div key={a.id} className="agent-row" data-agent-row={a.id} data-selected={expanded}
      data-client-state={showSwitch ? a.state === 'managed' ? 'gateway' : 'off' : undefined}
      data-state={stale ? 'unknown' : a.state} data-access={automatic ? 'default' : 'manual'}
      onClick={event => { if (isRowSurface(event)) toggleHint(); }}>
      <AgentPoster id={a.id}/>
      <button type="button" data-agent="focus" aria-expanded={expanded} className="agent-focus"
        aria-controls={expanded ? hintId : undefined} onClick={toggleHint}>
        <AgentLogo id={a.id}/>
        <span title={a.name + ' · ' + description}><strong>{a.name}</strong><small>{description}</small>
        </span>
      </button>
      {showSwitch ? <>
        <GatewaySwitch name={a.name} managed={a.state === 'managed'} disabled={disabled} hint={hint}
          change={() => {
            if (antigravity) bridge?.toggle();
            else if (primary) begin(a, primary, primary === 'restore' && a.restoreToAdded);
          }}/>
        {pin}
      </> : <span className="agent-status" data-tone={stale || review ? 'warn' : active(a) ? a.verified ? 'ok' : 'set' : ''}>
          <span className="agent-state-text">
            {status}
            {!review && !stale && (undo && primary === 'takeover' ? undoButton : selector ?
              <button type="button" className="agent-inline" data-agent="select" aria-haspopup="dialog"
                onClick={() => setDetails(a)}>{zh ? '如何选择' : 'How to select'}</button>
              : step && <button type="button" className="agent-inline" data-agent="next-step"
                  aria-expanded={expanded} aria-controls={expanded ? hintId : undefined} onClick={toggleHint}>
                  {a.restart ? (zh ? '重启说明' : 'Restart steps') : (zh ? '新建会话' : 'New session')}
                </button>)}
          </span>
          {a.catalogChanged && !review && !stale && <button type="button" className="agent-inline" data-agent="catalog-update"
            disabled={busy} onClick={() => setDetails(a)}>{zh ? '列表有更新' : 'Catalog changed'}</button>}
          {pin}
        </span>}
      <button className="icon-button" data-agent="details" aria-haspopup="dialog"
        aria-label={a.name + (zh ? ' · 详情和操作' : ' · Details and actions')} disabled={busy || stale}
        onClick={showDetails}><Ellipsis size={17}/></button>
      {showSwitch ? <>
        {(antigravity && bridge?.restart || step || a.catalogChanged || undo) && <div className="agent-mode-note">
          {antigravity && bridge?.restart && <button type="button" data-agent="restart" className="agent-inline agent-restart"
            onClick={bridge.restart}>{zh ? '待重启' : 'Restart pending'}</button>}
          {undo && undoButton}
          {a.catalogChanged && <button type="button" className="agent-inline" data-agent="catalog-update"
            disabled={busy} onClick={() => setDetails(a)}>{zh ? '列表有更新' : 'Catalog changed'}</button>}
          {step && <button type="button" className="agent-inline" data-agent="next-step" onClick={toggleHint}>
            {a.restart ? (zh ? '重启说明' : 'Restart steps') : (zh ? '新建会话' : 'New session')}</button>}
        </div>}
      </> : stale ? <button type="button" data-agent="retry" className="agent-setup" disabled={busy} onClick={refresh}>
        {zh ? '重试' : 'Retry'}
      </button> : review ? <button type="button" data-agent="review" className="agent-setup"
        disabled={busy || (bridgeReview && api.sandbox)} aria-haspopup="dialog"
        onClick={() => { if (bridgeReview) bridge.toggle(); else setDetails(a); }}
        aria-label={(zh ? '核对 ' : 'Review ') + a.name}>
        {zh ? '核对' : 'Review'}
      </button> : undo ? undoButton :
        <button type="button" data-agent="setup" data-agent-action={primary ?? 'info'} className="agent-setup"
          disabled={busy || (primary === 'add' && needsSetup)} aria-haspopup="dialog"
          aria-label={a.name + ' · ' + (primary ? actionTitle(primary, zh) : status)}
          onClick={() => { if (primary) begin(a, primary); else showDetails(); }}>
          {a.state === 'assisted' ? (zh ? '向导' : 'Guide') :
           primary === 'add' ? (zh ? '添加' : 'Add') : primary === 'restore' ? (zh ? '还原' : 'Restore') : (zh ? '查看' : 'View')}
        </button>}
      {expanded && <small id={hintId} className="agent-row-hint">
        {a.name} · {stale ? status : [review && issueLabel(a.issue, zh), step, hint].filter(Boolean).join(' · ') || status}
      </small>}
    </div>;
  };
  return <div className="agent-access" data-agent="access" aria-busy={loading || saving}>
    <div className="client-switch">
      <div className="route-tabs" role="group" aria-label={zh ? '接入方式' : 'Connection method'}>
        <button data-agent="overview" aria-pressed={true} onClick={() => focus(undefined)}>
          <LayoutGrid size={15}/>{zh ? '客户端列表' : 'Clients'}
        </button>
        <button data-agent="manual" aria-pressed={false} onClick={manual}>
          <Terminal size={15}/>{zh ? '手动接入与密钥' : 'Setup & keys'}
        </button>
      </div>
      <div className="agent-tools">
        <button type="button" className="text-button agent-rescan" data-agent="refresh"
          title={api.sandbox ? (zh ? '仅检查隔离目录' : 'Check sandbox only') :
            (zh ? '检查默认配置、常见安装位置和本机管理记录' : 'Check default settings, common install locations and local management records')}
          disabled={busy} onClick={() => { setApplied(undefined); void refresh(); bridge?.refresh(); }}>
          <RefreshCw size={15} className={loading ? 'agent-spin' : ''}/>{zh ? '重新检测' : 'Rescan'}
        </button>
        <label className="agent-search"><Search size={14}/>
          <input data-agent="search" type="search" value={search} placeholder={zh ? '查找客户端' : 'Find a client'}
            aria-label={zh ? '查找客户端' : 'Find a client'} onChange={e => {setSearch(e.target.value); focus(undefined);}}/>
        </label>
      </div>
    </div>
    {api.sandbox && <p className="agent-info" data-agent="sandbox">{zh
      ? '隔离演示 · 接管与恢复仅修改隔离目录下的客户端配置。'
      : 'Sandbox · Client setup and restore only affect the isolated configuration directory.'}</p>}
    {failed && <p role="alert" className="agent-caution">{zh ? '暂时无法读取客户端状态，请刷新后重试。'
      : 'Unable to read client status. Refresh to retry.'}</p>}
    {needsSetup && <div className="agent-prerequisite" role="status">
      <span>{zh ? '网关接管需要可用槽位。已有备份仍可还原。' : 'Gateway mode requires a slot. Existing backups can still be restored.'}</span>
      <button type="button" className="secondary-button" onClick={configure} data-agent="configure">
        {hasProviders === false ? (zh ? '添加供应商' : 'Add provider') : (zh ? '配置槽位' : 'Configure slots')}
      </button>
    </div>}
    {saving && <p role="status" className="agent-info">{zh ? '正在应用变更…' : 'Applying changes…'}</p>}
    {applied && <AgentOutcome client={client} outcome={applied} clients={items ?? []} sandbox={api.sandbox}
      busy={busy} refresh={refresh} dismiss={() => setApplied(undefined)}/>}
    <AgentList key={String(api.sandbox)} clients={all} filter={filter} loading={!items && !failed} failed={failed}
      sandbox={api.sandbox} restart={!!bridge?.restart} manual={manual} row={row}
      clear={() => { setSearch(''); focus(undefined); }}/>
    <div className="agent-footer">
      <span><ShieldCheck size={15}/>{zh ? '各客户端独立接管。关闭后恢复接入前的配置。' : 'Manage each client separately. Off restores its previous settings.'}</span>
      {!filter && !failed && !!(on.length || off.length) && <details className="agent-bulk">
        <summary data-agent="batch-menu">{zh ? '批量操作' : 'Batch actions'}<ChevronDown size={13}/></summary>
        <BatchControls managed={on.length} remaining={off.length} disabled={busy || failed}
          needsSetup={needsSetup} preview={batch}/>
      </details>}
      <button data-agent="cc-switch" className="text-button" onClick={ccSwitch}>
        <Layers size={15}/>{zh ? '导入到 CC Switch' : 'Import to CC Switch'}<ArrowUpRight size={14}/>
      </button>
    </div>
    {details && <AgentDetails agent={details} sandbox={api.sandbox} sync={api.sync} refresh={refresh} reveal={api.revealBackup} close={() => setDetails(undefined)}
      disabled={failed || busy} start={(action, fullRestore) => {
        if (needsSetup && writing(action)) {setDetails(undefined); configure?.();}
        else begin(details, action, fullRestore);
      }} manual={manual} ccSwitch={ccSwitch}/>}
    {operation && <AgentPreview operation={operation} api={api} routes={routes} openRoutes={openRoutes}
      offerAddition={() => setOperation({action:'add', targets:operation.targets})}
      cancel={() => setOperation(undefined)} apply={(id, action) => void apply(id, action)}/>}
  </div>;
}

function clientStep(a: AgentInfo, action: Action, zh: boolean) {
  if (action === 'launch') return '';
  const steps: string[] = [];
  if (a.restart) {
    if (a.id === 'openclaw') steps.push(zh ? '重启 OpenClaw Gateway' : 'Restart the OpenClaw Gateway');
    else if (a.id === 'pi') steps.push(zh ? '重新打开桌面端或新建会话' : 'Reopen the desktop app or start a new session');
    else if (a.kind === 'desktop') steps.push(zh ? '完全退出后重新打开' : 'Quit and reopen the app');
    else if (a.kind === 'cli') steps.push(zh ? '重启 CLI 并新建会话' : 'Restart the CLI and start a new session');
    else steps.push(zh ? '重新打开客户端并新建会话' : 'Reopen the client and start a new session');
  }
  if (!a.restart && action === 'takeover') steps.push(zh ? '新建会话' : 'Start a new session');
  if (writing(action) && a.id === 'copilot') steps.push(zh ? '用 /model 核对 dispatch/primary' : 'Check dispatch/primary in /model');
  else if (writing(action) && a.id === 'codebuddy') steps.push(zh ? '在 /model 确认选用 Dispatch' : 'Confirm Dispatch in /model');
  else if (action === 'add') steps.push(zh ? '手动选择 Dispatch' : 'Select Dispatch manually');
  return steps.join(zh ? '，再' : '. ');
}

function RestartClient({ client, target, busy }: {
  client: DispatchAdminClient; target: 'codex' | 'claude-desktop'; busy: boolean;
}) {
  const zh = useLang() === 'zh';
  const [running, setRunning] = useState<boolean | null>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    let live = true;
    void client.clientRuntime(target).then(runtime => {
      if (live) setRunning(runtime.running);
    }).catch(() => { if (live) setRunning(null); });
    return () => { live = false; };
  }, [client, target]);
  if (running === null) return null;
  const name = target === 'codex' ? 'Codex' : 'Claude Desktop';
  const restart = async () => {
    setPending(true);
    try {
      const result = await client.restartClient(target, !running);
      setMessage(result.busy ? (zh ? '网关忙，请稍后重试' : 'Gateway busy. Try again later.')
        : result.opened || result.restarted ? (zh ? '已启动' : 'Started') : result.message);
      if (result.opened) setRunning(true);
    } catch {
      setMessage(zh ? '请手动核对应用状态' : 'Check the application status manually.');
    } finally {
      setPending(false);
    }
  };
  return <>
    <button type="button" className="text-button" disabled={busy || pending} onClick={restart}>
      {(running ? (zh ? '重启 ' : 'Restart ') : (zh ? '打开 ' : 'Open ')) + name}
    </button>
    {message && <span role="status">{message}</span>}
  </>;
}

export function AgentOutcome({ client, outcome, clients, sandbox, busy, refresh, dismiss }: {
  client?: DispatchAdminClient;
  outcome: Outcome; clients: AgentInfo[]; sandbox: boolean; busy: boolean; refresh: () => void; dismiss: () => void;
}) {
  const zh = useLang() === 'zh';
  const { results, action, conflicts } = outcome;
  const result = useRef<HTMLDivElement>(null);
  // Confirmation may have come from the last row. Only reveal a new outcome, never a status poll.
  useEffect(() => { result.current?.scrollIntoView({ block: 'nearest' }); }, [outcome]);
  const grouped = new Map<AgentIssue, string[]>();
  const steps = new Map<string, string[]>();
  const done = results.filter(r => r.ok).length;
  const missed = results.length - done + conflicts.length;
  const verify = !!done && !sandbox && writing(action);
  let verified = 0;
  function group(issue: AgentIssue, name: string) {
    grouped.set(issue, [...(grouped.get(issue) ?? []), name]);
  }
  for (const agent of conflicts) group(agent.issue ?? 'conflict', agent.name);
  for (const r of results) {
    const a = clients.find(client => client.id === r.id);
    if (!r.ok) group(r.issue ?? 'failed', a?.name ?? r.id);
    else if (a && !sandbox && action !== 'forget' && action !== 'launch' && a.id !== 'antigravity') {
      if (verify && active(a) && a.verified && !a.issue) { verified++; continue; }
      const step = clientStep(a, action, zh);
      if (step) steps.set(step, [...(steps.get(step) ?? []), a.name]);
    }
  }
  const returned = results.filter(r => r.ok && action === 'restore' && r.restoreToAdded)
    .map(r => clients.find(client => client.id === r.id)?.name ?? r.id);
  const pending = verify && verified < done;
  const caution = !results.length || !!missed;
  return <div ref={result} className={'agent-result ' + (caution ? 'agent-caution' : 'agent-info')} data-agent="result">
    <div role="status" className="agent-result-body">
      {!results.length ? <strong>{zh ? '无法确认操作结果，请刷新核对。' : 'Outcome unconfirmed. Refresh to check.'}</strong>
        : action === 'launch' && done
          ? <strong>{zh ? '已启动 ' + done + ' 个客户端' : done === 1 ? '1 client launched' : done + ' clients launched'}</strong>
          : <strong>{zh ? '已完成 ' + done + ' 项' : done + ' completed'}
            {!!missed && (zh ? ' · 跳过或未完成 ' + missed + ' 项' : ' · ' + missed + ' skipped or incomplete')}
            {!!verified && (zh ? ' · 请求已验证 ' + verified + '/' + done : ' · Requests verified ' + verified + '/' + done)}
          </strong>}
      {!!done && action === 'launch' && <div>{zh
        ? '客户端在新终端中启动，临时密钥在进程退出或 Dispatch 退出时撤销。'
        : 'The client started in a new terminal. The temporary key is revoked when the process exits or Dispatch quits.'}</div>}
      {!!returned.length && <div data-agent="restored-added">
        {returned.join(zh ? '、' : ', ')} · {zh ? '已关闭接管，保留原先添加的 Dispatch 模型。' : 'Takeover stopped. The previously added Dispatch model was kept.'}
      </div>}
      {!!done && action === 'forget' && <div>{zh ? '当前文件未改动，请手动检查客户端配置。' : 'Files were left unchanged. Check the client settings manually.'}</div>}
      {!!done && action !== 'forget' && sandbox && <div>{zh ? '仅更新了隔离目录，真实客户端不受影响。' : 'Only sandbox files changed. Your clients are unaffected.'}</div>}
      {[...steps].map(([step, names]) => <div className="agent-result-step" key={step}>{names.join(zh ? '、' : ', ')} · {step}</div>)}
      {pending && <div>{action === 'add' && (zh ? '原默认模型不变。' : 'Your default model is unchanged. ')}
        {zh ? '请在客户端通过 Dispatch 发送一次请求，再刷新验证。' : 'Send a request through Dispatch from the client, then refresh to verify.'}</div>}
      {[...grouped].map(([issue, names]) => <div key={issue}>{names.join(', ')} · {issueLabel(issue, zh)}</div>)}
    </div>
    <div className="agent-result-actions">
      {(pending || caution) && <button type="button" className="text-button" data-agent="result-refresh" disabled={busy} onClick={refresh}>
        <RefreshCw size={14} className={busy ? 'agent-spin' : ''}/>
        {pending ? (zh ? '刷新验证' : 'Refresh to verify') : (zh ? '刷新状态' : 'Refresh status')}
      </button>}
      {client && !sandbox && action !== 'forget' && action !== 'launch' && results.map(row =>
        row.ok && (row.id === 'codex' || row.id === 'claude-desktop') &&
          <RestartClient key={row.id} client={client} target={row.id} busy={busy}/>)}
      <button type="button" className="text-button" data-agent="result-dismiss" onClick={dismiss}>{zh ? '知道了' : 'Got it'}</button>
    </div>
  </div>;
}

export function AgentDetails({ agent: a, close, disabled, start, manual, ccSwitch, reveal, sandbox, sync, refresh }: {
  sync?: AgentAPI['sync']; refresh?: () => void;
  reveal?: AgentAPI['revealBackup']; sandbox?: boolean;
  agent: AgentInfo; close: () => void; disabled: boolean; start: (action: Action, fullRestore?: boolean) => void;
  manual: () => void; ccSwitch: () => void;
}) {
  const lang = useLang();
  const zh = lang === 'zh';
  const [missing, setMissing] = useState(false);
  const [syncStatus, setSyncStatus] = useState<'syncing' | 'done' | AgentIssue>();
  async function synchronize() {
    if (!sync || syncStatus === 'syncing') return;
    setSyncStatus('syncing');
    try {
      const [result] = await sync(a.id);
      setSyncStatus(result?.id === a.id && result.ok ? 'done' : result?.issue ?? 'failed');
    } catch { setSyncStatus('failed'); }
    finally { refresh?.(); }
  }
  disabled = disabled || syncStatus === 'syncing';
  const automatic = canManageDefault(a);
  const assisted = a.state === 'assisted' || (!a.actions.length && a.state === 'off');
  const hint = clientHint(a, lang);
  const actions = (['takeover', 'add', 'restore', 'forget'] as const).filter(action =>
    a.actions.includes(action) && (a.state === 'conflict' ? action === 'forget' || action === 'restore'
      : action === 'restore' || (automatic ? action === 'takeover' : action === 'add')));
  function description(action: Action) {
    if (action === 'restore' && a.restoreToAdded) return zh ? '关闭接管，保留添加' : 'Stop managing and keep the model';
    if (action === 'takeover' && a.state === 'added') return zh ? '接管默认连接' : 'Take over the default';
    if (active(a) && writing(action)) return a.allSlots
      ? (zh ? '更改默认项并重签' : 'Change selection and reissue key')
      : (zh ? '接入全部槽位' : 'Connect all slots');
    return actionTitle(action, zh, a.state === 'added');
  }
  return <Prompt title={a.name} close={close}>
    <div className="agent-dialog" data-agent="info">
      <strong>{agentStatus(a, zh)}{a.model && ' · ' + a.model}</strong>
      {a.allSlots && <p data-agent="catalog">{a.id === 'codex'
        ? (zh ? '网关目录自动更新，重新打开模型列表即可。' : 'Reopen the picker to fetch the latest gateway catalog.')
        : (zh ? '新增槽位立即可用。Dispatch 自动同步本地列表。若列表仍未更新，请退出客户端后再同步。'
          : 'New slots are available immediately. Dispatch syncs local lists automatically. If the list is stale, quit the client and sync again.')}</p>}
      {syncStatus && syncStatus !== 'syncing' && <p role="status" data-agent="sync-result">{syncStatus === 'done'
        ? (zh ? '列表已同步，密钥未变。重新打开客户端查看。' : 'Synced with the same key. Reopen the client.')
        : syncStatus === 'unsupported'
          ? (zh ? '请重新确认接入并重签密钥，以启用列表同步。' : 'Review the connection and reissue its key to enable syncing.')
          : syncStatus === 'busy'
            ? (zh ? '请先退出客户端，等待在途请求结束后重试。' : 'Quit the client and wait for active requests to finish before retrying.')
            : issueLabel(syncStatus, zh)}</p>}
      {a.allSlots === false && active(a) && <p className="agent-caution">{zh
        ? '旧版密钥仅限原槽位。接入全部槽位后，原密钥将失效。'
        : 'Your previous key is limited to its original slot. Connecting all slots replaces it.'}</p>}
      {!!a.issue && <p className="agent-caution">{issueLabel(a.issue, zh)}</p>}
      {a.state === 'managed' && !needsReview(a) && <p>{zh
        ? '默认连接已设为 Dispatch。新会话的请求经 Dispatch 本机网关转发，现有会话或项目设置可能保留原连接。'
        : 'The default now points to the local Dispatch gateway. Existing sessions or project settings can retain another connection.'}</p>}
      {a.state === 'added' && <p>{zh
        ? '已添加 Dispatch 模型，未更改默认连接。在客户端选用该模型后，请求经 Dispatch 本机网关转发。撤销添加前，请先切回原模型。'
        : 'Your default is unchanged. Select the Dispatch model in the client to route requests through the local Dispatch gateway. Switch back before undoing the addition.'}</p>}
      {a.preserveEdits && <p data-agent="preserve-edits">{zh
        ? '检测到其他设置有变化。还原时会保留这些修改。'
        : 'Other settings changed. Restoring will keep these edits.'}</p>}
      {a.restoreToAdded && <p>{zh
        ? '从列表选择「关闭」会还原到添加前。若希望保留已添加的模型，请在此选择「关闭接管，保留添加」。'
        : 'Off restores pre-add settings. To keep the added model, choose “Stop managing and keep the model” here.'}</p>}
      {hint && <p>{hint}</p>}
      {!!a.files.length && <div className="agent-file-list">{a.files.map(f => <code key={f}>{f}</code>)}</div>}
      {!sandbox && active(a) && !a.issue && a.id !== 'antigravity' && <p>{a.verified
        ? zh ? '本机网关已收到此客户端独立密钥的成功请求。' : 'The gateway recorded a successful request using this client key.'
        : zh ? '请在客户端通过 Dispatch 发送一次请求，再刷新验证。'
          : 'Send a request through Dispatch from the client, then refresh to verify.'}</p>}
      {a.state === 'conflict' && a.id !== 'antigravity' && !a.actions.includes('restore') && <p>{zh
        ? '为保护外部修改，已暂停自动写入和恢复。请备份当前配置，核对文件后再刷新。'
        : 'Automatic changes and restore are paused to protect external edits. Back up and inspect your files, then refresh.'}</p>}
      {a.keyId && reveal && <p><button className="text-button" data-agent="backup" disabled={disabled}
        onClick={() => void reveal(a.id).then(ok => setMissing(!ok), () => setMissing(true))}>
        {zh ? '定位本机备份' : 'Show local backup'}</button> · {missing
          ? (zh ? '找不到备份，请刷新。' : 'Backup not found. Refresh to check.')
          : (zh ? '可能含原有凭据，请勿分享。' : 'May contain previous credentials. Keep private.')}</p>}
      <div className="agent-actions">
        {assisted && a.id !== 'antigravity' && <>
          <button className="secondary-button" onClick={manual}>{zh ? '手动接入' : 'Manual setup'}</button>
          {!a.id.startsWith('qoder') && a.id !== 'codebuddy' &&
            <button className="secondary-button" onClick={ccSwitch}>CC Switch</button>}
        </>}
        {sync && a.allSlots && a.id !== 'codex' && !a.issue && active(a) && a.catalogChanged && syncStatus !== 'done' &&
          <button className="secondary-button" data-agent="sync" disabled={disabled} onClick={() => void synchronize()}>
            {zh ? '同步列表' : 'Sync list'}</button>}
        {a.actions.includes('launch') && !sandbox && a.id !== 'antigravity' &&
          <button className="secondary-button" data-agent="launch" disabled={disabled}
            onClick={() => start('launch')}>{zh ? '临时启动…' : 'Temporary launch…'}</button>}
        {actions.map(action => <button key={action} className="secondary-button" data-agent={action} disabled={disabled}
          onClick={() => start(action)}>{description(action)}…</button>)}
        {a.restoreToAdded && actions.includes('restore') &&
          <button className="secondary-button" data-agent="full-restore" disabled={disabled}
            onClick={() => start('restore', true)}>{zh ? '还原到添加前…' : 'Restore pre-add settings…'}</button>}
        <button className="secondary-button" data-agent="close" onClick={close}>{zh ? '关闭' : 'Close'}</button>
      </div>
    </div>
  </Prompt>;
}

export function matchesPlan(plan: AgentPlan, request: AgentRequest, targets?: AgentInfo[]) {
  // A client may have changed between listing and preview. A full restore cannot
  // stand in for a promise to retain an earlier model registration (or vice versa).
  if (targets && request.action === 'restore' && plan.items.some(item => {
    const original = targets.find(a => a.id === item.id);
    return item.ok && !!item.restoreToAdded !== (!request.fullRestore && !!original?.restoreToAdded);
  })) return false;
  const same = (ids: AgentId[]) => ids.length === request.ids.length &&
    new Set(ids).size === ids.length && ids.every(id => request.ids.includes(id));
  const tiers = plan.request.tierModels;
  if (Object.keys(tiers ?? {}).length !== Object.keys(request.tierModels ?? {}).length ||
      Object.entries(request.tierModels ?? {}).some(([key, id]) => tiers?.[key as keyof ClaudeModelTiers] !== id)) return false;
  return !!plan.id && plan.request.action === request.action && plan.request.model === request.model &&
    plan.request.fullRestore === request.fullRestore && same(plan.request.ids) && same(plan.items.map(item => item.id));
}

export function AgentPreview({ operation, api, routes, cancel, apply, openRoutes, offerAddition }: {
  offerAddition?: () => void;
  openRoutes?: () => void;
  operation: Operation; api: AgentAPI; routes: Routes; cancel: () => void; apply: (id: string, action: Action) => void;
}) {
  const lang = useLang();
  const zh = lang === 'zh';
  const { targets, skipped, action, fullRestore } = operation;
  const desktop = !skipped && targets[0]?.id === 'claude-desktop';
  const undo = !skipped && action === 'restore' && targets[0]?.state === 'added';
  const upgrade = action === 'takeover' && targets.some(a => a.state === 'added');
  const returnToAdded = action === 'restore' && !fullRestore && targets.some(a => a.restoreToAdded);
  const singleAction = fullRestore ? (zh ? '还原到添加前' : 'Restore pre-add settings')
    : returnToAdded ? (zh ? '关闭接管' : 'Stop managing') : actionTitle(action, zh, undo);
  const catalog = agentModels(routes);
  const slotCount = discoverableSlots(routes.slots).groups.length;
  const overLimit = desktop && catalog.length > CLAUDE_DESKTOP_LIMIT;
  const options = overLimit ? [] : catalog;
  const current = targets.length === 1 && targets[0]?.model;
  const [model, setModel] = useState(() => options.find(o => o.id === current)?.id ??
    options.find(o => o.preferred)?.id ?? options[0]?.id ?? '');
  const bindTiers = action === 'takeover' && targets.some(a => a.id === 'claude');
  const [tierModels, setTierModels] = useState<ClaudeModelTiers>({});
  const [risk, acknowledge] = useState(false);
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<{ request: AgentRequest; plan?: AgentPlan }>();
  const needsModel = writing(action) || action === 'launch';
  const launching = action === 'launch';
  const valid = !needsModel || options.some(o => o.id === model);
  const request = useMemo<AgentRequest>(() => ({
    ...(bindTiers && Object.keys(tierModels).length ? { tierModels } : {}),
    ids: targets.map(a => a.id), action, ...(needsModel ? { model } : {}), ...(fullRestore ? { fullRestore } : {}),
  }), [targets, action, needsModel, model, fullRestore, bindTiers, tierModels]);
  useEffect(() => {
    if (!valid) return;
    let live = true;
    setResult(undefined);
    void api.preview(request).then(plan => {
      if (live) setResult({ request, plan: matchesPlan(plan, request, targets) ? plan : undefined });
    }).catch(() => { if (live) setResult({ request }); });
    return () => { live = false; };
  }, [api, request, targets, valid, retry]);
  const plan = result?.request === request ? result.plan : undefined;
  const ready = plan?.items.filter(item => item.ok) ?? [];
  const blocked = plan?.items.filter(item => !item.ok) ?? [];
  const eligible = ready.length;
  const conflicts = skipped?.filter(needsReview) ?? [];
  const unchanged = skipped?.filter(a => !needsReview(a)) ?? [];
  const missed = blocked.length + conflicts.length;
  // An explicit DSH reasoning level can block a default switch while the
  // provider is still safe to register. Always run a fresh add-only preview.
  const canOfferAddition = offerAddition && !skipped && action === 'takeover' &&
    targets.length === 1 && targets[0]?.id === 'dsh' && targets[0].state === 'off' &&
    targets[0].actions.includes('add') && blocked.some(item => item.issue === 'conflict');
  const allow = valid && eligible > 0 && (action !== 'forget' || risk);
  const title = skipped ? action === 'restore' ? (zh ? '预览批量恢复' : 'Preview batch restore') : (zh ? '预览批量接管' : 'Preview batch setup')
    : (action === 'launch' ? (zh ? '临时启动' : 'Temporary launch') : singleAction) + ' · ' + targets[0]?.name;
  return <Prompt title={title} close={cancel}>
    <div className="agent-dialog" data-agent="preview" data-batch={!!skipped}>
      <div className="agent-preview-body">
        {api.sandbox && <p className="agent-info">{zh ? '仅修改隔离目录下的客户端配置。' : 'Affects sandbox client files only.'}</p>}
        {!needsModel && action === 'restore' && targets.some(a => a.state === 'added') &&
          <p className="agent-caution">{zh ? '若已手动选用 Dispatch，请先切回原模型。恢复后该客户端的 Dispatch 密钥会失效。'
            : 'Switch back to your original model first. Restoring revokes this client’s Dispatch key.'}</p>}
        {needsModel ? <>
          {!launching && desktop && <p className="agent-info">{zh
            ? '请先退出 Claude Desktop。接管启用第三方模式，菜单显示槽位名称和思考档位。网关别名只用于转发，实际模型由 Dispatch 决定。'
            : 'Quit Claude Desktop first. In third-party mode, the picker shows slot names and effort tiers. Gateway aliases route to your Dispatch models.'}</p>}
          <div className="agent-terms">
            <p>{launching
              ? (zh ? '临时启动只在本次进程中使用 Dispatch 网关，不修改客户端配置。' : 'The client uses the local Dispatch gateway for this process only. Client settings are not changed.')
              : action === 'add'
              ? (zh ? '保留当前默认模型，按需选择 Dispatch。可在列表中撤销添加。' : 'Add Dispatch and keep the current default. Undo the addition from the list.')
              : (zh ? '将默认连接设为 Dispatch。关闭接管时还原之前的默认连接。' : 'New sessions default to Dispatch. Switch off to restore the previous default.')}</p>
            {!launching && upgrade && <small data-agent="upgrade-added">{zh
              ? '当前只添加了模型。如需保留这次添加，可在详情中选择「关闭接管，保留添加」。'
              : 'To keep the existing optional model later, choose “Stop managing and keep the model” in details.'}</small>}
            {!launching && <small data-agent="all-slots">{zh
              ? '每个客户端使用独立密钥，可访问全部槽位，包括今后新增的槽位。'
              : 'Each client key covers all current and future slots. The default model is only the initial selection.'}</small>}
            {!launching && <small>{zh ? '原配置仅备份在本机，可能含已有凭据。账号与订阅仍由原客户端管理。'
              : 'Original settings are backed up on this device and may contain credentials. Accounts and subscriptions stay with the client.'}</small>}
            <small>{launching
              ? (zh ? '临时密钥通过环境变量传入，进程退出或 Dispatch 退出时撤销；已有配置或环境变量可能覆盖连接。请求可能产生费用。'
                : 'The temporary key is passed through environment variables and revoked when the process exits or Dispatch quits. Existing settings or environment variables may override the connection. Charges may apply.')
              : action === 'add'
              ? (zh ? '在客户端选用 Dispatch 模型后，请求经 Dispatch 本机网关转发，可能产生费用。'
                : 'Selecting the Dispatch model routes requests through the local Dispatch gateway to the selected model. Charges may apply.')
              : (zh ? '新会话的请求默认经 Dispatch 本机网关转发，可能产生费用。'
                : 'New sessions default to the local Dispatch gateway, which forwards requests to the selected model. Charges may apply.')}</small>
          </div>
          {!launching && targets.some(active) && <p className="agent-caution">{zh ? '将重新签发独立密钥，旧密钥失效。'
            : 'This reissues the client key and invalidates the previous one.'}</p>}
          <details className="agent-catalog" open={!options.length || undefined}>
            <summary>{zh ? '全部 ' + slotCount + ' 个槽位 · ' + catalog.length + ' 个模型 ID' :
              'All slots (' + slotCount + ') · Model IDs (' + catalog.length + ')'}</summary>
            <div className="agent-catalog-list">
            {catalog.map(o => <code key={o.id}>{desktop ? o.displayName : o.id}</code>)}
            </div>
            <small>{desktop ? (zh ? '档位分别显示，默认项排在最前。' : 'Effort levels appear separately, with the default first.') : zh ? '可按 Model ID 调用。客户端内的列表受其支持范围限制。'
              : 'Request these IDs directly. The native picker may show a subset.'}</small>
          <label className="agent-model">{action === 'add' ? (zh ? '首选模型（保留原默认）' : 'Preferred model (keeps current default)') :
            launching ? (zh ? '本次启动模型' : 'Launch model') : (zh ? '默认模型' : 'Default model')}
            <select data-agent="model" value={valid ? model : ''} disabled={!options.length} onChange={event => setModel(event.target.value)}>
              {!valid && <option value="">{zh ? '请选择有效模型' : 'Select a valid slot'}</option>}
              {options.map(o => <option key={o.id} value={o.id}>{desktop ? o.displayName : o.label}</option>)}
            </select>
          </label>
          </details>
          {bindTiers && !!options.length && <details className="agent-tiers">
            <summary>{zh ? 'Claude Code 档位分流（可选）' : 'Claude Code tier bindings (optional)'}</summary>
            {(['opus', 'sonnet', 'haiku', 'fable'] as const).map(family => <label className="agent-model" key={family}>
              {family[0]!.toUpperCase() + family.slice(1)}
              <select value={tierModels[family] ?? ''} onChange={event => {
                const next = { ...tierModels };
                if (event.target.value) next[family] = event.target.value;
                else delete next[family];
                setTierModels(next);
              }}>
                <option value="">{zh ? '跟随主模型' : 'Follow default'}</option>
                {options.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
              </select>
            </label>)}
          </details>}
          {!options.length && <p role="alert" className="agent-caution">{overLimit
            ? (zh ? 'Claude Desktop 最多写入 ' + CLAUDE_DESKTOP_LIMIT + ' 个模型 ID，请减少槽位或思考档位。'
              : 'Claude Desktop supports up to ' + CLAUDE_DESKTOP_LIMIT + ' model IDs. Reduce the number of slots or tiers.')
            : (zh ? '请先在「模型编排」添加可用槽位。' : 'Add a slot in Model orchestration first.')}</p>}
        </> : action === 'forget' ? <p className="agent-caution" role="alert">{zh
          ? '此操作不可撤销。将吊销独立密钥并删除原配置备份，当前文件保持不变。客户端可能继续指向失效的密钥，需要手动修复。'
          : 'This cannot be undone. Forgetting revokes the key and deletes the original backup. Current files stay unchanged and may still reference a revoked key. Manual repair may be necessary.'}</p>
          : fullRestore ? <p className="agent-caution" data-agent="restore-original">{zh
            ? '将关闭接管、撤销原先的添加并吊销独立密钥。若已手动选用 Dispatch，请先在客户端切回原模型。'
            : 'Stop takeover, remove the previously added model and revoke its key. If you selected Dispatch manually, switch back first.'}</p>
          : <>
            {returnToAdded && <p data-agent="restore-to-added">{zh
              ? '此前添加过 Dispatch 的客户端将恢复原默认连接，保留已添加的模型并重新签发密钥。'
              : 'Clients with an earlier addition return to their previous default and keep the Dispatch model with a reissued key.'}</p>}
            {targets.some(a => !a.restoreToAdded) && <p>{zh
              ? '还原接入前的配置并吊销相应密钥。无法安全还原时会跳过。'
              : 'Restore the previous settings and revoke the associated keys. Unsafe changes will be skipped.'}</p>}
          </>}
        {action === 'restore' && ready.some(item => item.preserveEdits) &&
          <p className="agent-info" data-agent="preserve-edits">{zh
            ? '保留与本次接管无关的外部修改。'
            : 'Unrelated changes made after setup will be kept.'}</p>}
        {canOfferAddition && <div className="agent-terms">
          <p>{zh ? '默认配置有冲突。若已指定推理强度，可保留原设置，改为在客户端手动选择 Dispatch。'
            : 'The default conflicts with this setup. Keep your settings, including any reasoning level, and select Dispatch manually.'}</p>
          <button type="button" className="text-button" data-agent="preview-add" onClick={offerAddition}>
            {zh ? '预览仅添加模型' : 'Preview adding the model only'}</button>
        </div>}
        {returnToAdded && blocked.some(item => item.issue === 'unavailable' || item.issue === 'unsupported') &&
          <p role="alert" className="agent-caution">{zh
            ? '原先添加的模型暂时不可用。可先恢复对应槽位，或从客户端详情选择「还原到添加前」。'
            : 'The earlier model is unavailable. Restore its slot or use “Restore pre-add settings” in client details.'}</p>}
        {!!conflicts.length && <div className="agent-conflicts">
          {conflicts.map(a => <p key={a.id} className="agent-issue"><CircleAlert size={14}/>
            <span>{zh ? '跳过 · ' : 'Skipped · '}{a.name}　{issueLabel(a.issue ?? 'conflict', zh)}</span></p>)}
        </div>}
        {valid && (plan ? <div className="agent-changes">
          {[...blocked, ...ready].map(item => {
            const target = targets.find(a => a.id === item.id)!;
            const files = item.files.map(file => <code key={file}>{file}</code>);
            const message = needsModel && !desktop && !launching && clientHint(target, lang);
            const hint = message && <small>{message}</small>;
            const fileSummary = launching ? (zh ? '不修改文件' : 'No file changes')
              : zh ? item.files.length + ' 个文件' : item.files.length + (item.files.length === 1 ? ' file' : ' files');
            if (skipped) return <details key={item.id} data-agent-plan={item.id} data-eligible={item.ok} open={!item.ok}>
              <summary>
                <ChevronDown size={14}/><strong>{target.name}</strong>
                <span>{item.ok ? fileSummary : zh ? '跳过' : 'Skipped'}</span>
              </summary>
              {!item.ok && <small className="agent-issue">{issueLabel(item.issue, zh)}</small>}
              {item.ok && action === 'restore' && item.restoreToAdded &&
                <small>{zh ? '恢复默认连接并保留已添加的模型。' : 'Restore the previous default and keep the added model.'}</small>}
              {files}{hint}
            </details>;
            return <div key={item.id} data-agent-plan={item.id} data-eligible={item.ok}>
              <strong>{target.name}</strong>
              <span>{item.ok ? singleAction : (zh ? '跳过 · ' : 'Skipped · ') + issueLabel(item.issue, zh)}</span>
              {files}{hint}
            </div>;
          })}
        </div> : result?.request === request ? <p className="agent-caution" role="alert">
          {zh ? '无法核对变更范围，未应用任何更改。' : 'Could not verify the scope. No changes applied.'}
          <button className="text-button" onClick={() => setRetry(n => n + 1)}>{zh ? '重新预览' : 'Retry preview'}</button>
        </p> : <p role="status"><LoaderCircle size={14} className="agent-spin"/>{zh ? '正在核对变更…' : 'Checking changes…'}</p>)}
        {!!unchanged.length && <details className="agent-unchanged">
          <summary><ChevronDown size={14}/>{zh ? '本次不涉及' : 'Outside this change'} · {unchanged.length}</summary>
          <small>{unchanged.map(a => a.name).join(zh ? '、' : ', ')}</small>
        </details>}
        {action === 'forget' && <label className="agent-risk">
          <input data-agent="ack-forget" type="checkbox" checked={risk} onChange={e => acknowledge(e.target.checked)}/>
          {zh ? '我了解原备份会永久删除，无法再通过 Dispatch 恢复。' : 'I understand the backup will be permanently deleted and Dispatch cannot restore it.'}
        </label>}
      </div>
      <div className="agent-actions">
        {plan && skipped && <span data-agent="counts" role="status">
          {zh ? '可应用 ' + eligible + ' · 跳过 ' + missed : eligible + ' eligible · ' + missed + ' skipped'}
        </span>}
        <button data-agent="cancel" className="secondary-button" onClick={cancel}>{zh ? '取消' : 'Cancel'}</button>
        {needsModel && !options.length && openRoutes
          ? <button data-agent="configure-slots" className="primary-button" onClick={() => { cancel(); openRoutes(); }}>
              {zh ? '前往模型编排' : 'Open model orchestration'}<ArrowUpRight size={14}/>
            </button>
          : <button data-agent="confirm" disabled={!allow} className="primary-button" data-danger={action === 'forget'}
              onClick={() => { if (allow && plan) apply(plan.id, action); }}>
              {skipped && plan ? confirmLabel(action, zh, eligible) : action === 'forget' ? confirmLabel(action, zh) : singleAction}
            </button>}
      </div>
    </div>
  </Prompt>;
}
