import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight, ChevronDown, CircleAlert, Ellipsis, Search, Layers, LayoutGrid, LoaderCircle,
  RefreshCw, Route, RotateCcw, ShieldCheck, Terminal,
} from 'lucide-react';
import { supportsClaudeDesktopModel } from '../../../core/src/config/agent-models';
import { discoverableSlots } from '../../../core/src/sanitizer/effort';
import type {
  AgentAPI, AgentId, AgentInfo, AgentIssue, AgentPlan, AgentRequest, AgentResult, Routes, Takeover,
} from '../api/client';
import { useLang } from '../i18n';
import { Prompt } from './Workspace';
import { AgentList, isRowSurface } from './AgentList';
import { AgentLogo, AgentPoster } from './AgentPoster';
import './agent-access.css';

export type AgentBridge = { restart?: () => void; state: Takeover; toggle: () => void; busy: boolean; refresh: () => void };
type Action = 'add' | 'takeover' | 'restore' | 'forget';
type Operation = { action: Action; targets: AgentInfo[]; skipped?: AgentInfo[] };
type Outcome = { results: AgentResult[]; action: Action; conflicts: AgentInfo[] };
type Props = { onConnected?: (active: boolean) => void; openRoutes?: () => void; configure?: () => void; hasProviders?: boolean; api: AgentAPI; routes: Routes; bridge?: AgentBridge; manual: () => void; ccSwitch: () => void };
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
export function agentStatus(a: AgentInfo, zh: boolean) {
  if (a.state === 'conflict') return zh ? '配置冲突' : 'Conflict';
  if (a.issue === 'revoked') return zh ? '密钥已撤销' : 'Key revoked';
  if (a.issue && a.issue !== 'missing' && a.issue !== 'unsupported') return zh ? '需处理' : 'Needs attention';
  if (a.id === 'antigravity' && active(a)) return zh ? '已接管' : 'Bridged';
  if (active(a)) {
    if (a.verified) return zh ? '请求已验证' : 'Request verified';
    if (a.state === 'added') return zh ? '已添加' : 'Added';
    return zh ? '已接管' : 'Managed';
  }
  if (a.state === 'assisted') return zh ? '辅助接入' : 'Assisted';
  if (!a.detected) return zh ? '未检测到' : 'Not detected';
  return zh ? '未接管' : 'Not managed';
}

export function batchTargets(items: AgentInfo[], action: 'takeover' | 'restore') {
  return items.filter(a => a.id !== 'antigravity' && a.actions.includes(action) &&
    (action === 'restore' ? a.state === 'managed' : a.detected && a.state === 'off'));
}

export function agentModels(routes: Routes) {
  return discoverableSlots(routes.slots).groups.flatMap(({ slot, ids }) => ids.map(id => ({
    id, label: slot.displayName === id ? id : slot.displayName + ' · ' + id,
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
  if (a.state === 'conflict' || a.state === 'assisted') return;
  if (active(a)) return a.actions.includes('restore') ? 'restore' : undefined;
  return a.actions.includes('takeover') ? 'takeover' : a.actions.includes('add') ? 'add' : undefined;
}

function actionTitle(action: Action, zh: boolean, undo = false) {
  if (undo && action === 'restore') return zh ? '撤销添加' : 'Undo addition';
  switch (action) {
    case 'add': return zh ? '仅添加' : 'Add only';
    case 'takeover': return zh ? '接管' : 'Take over';
    case 'restore': return zh ? '还原配置' : 'Restore settings';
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
  if (count === undefined || action === 'add') return actionTitle(action, zh);
  if (!count) return zh ? '无可应用项' : 'No eligible clients';
  if (zh) return (action === 'restore' ? '恢复 ' : '接管 ') + count + ' 个客户端';
  return (action === 'restore' ? 'Restore ' : 'Connect ') + count + (count === 1 ? ' client' : ' clients');
}

export function AgentAccess({ api, routes, bridge, manual, ccSwitch, configure, onConnected, openRoutes, hasProviders }: Props) {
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
  const refresh = useCallback(async () => {
    if (applying.current) return;
    const rev = ++generation.current;
    setLoading(true);
    try {
      const rows = await api.list();
      if (rev !== generation.current) return;
      const clients = rows.filter(a => a.id !== 'antigravity');
      setItems(clients);
      onConnected?.(clients.some(active));
      setFailed(false);
    } catch {
      if (rev === generation.current) setFailed(true);
    } finally { if (rev === generation.current) setLoading(false); }
  }, [api, onConnected]);
  useEffect(() => {
    void refresh();
    return () => { generation.current++; };
  }, [refresh]);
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
  const begin = (a: AgentInfo, action: Action) => {
    setDetails(undefined);
    setOperation({ action, targets: [a] });
  };
  const batch = (restore: boolean) => {
    const targets = restore ? on : off;
    if (busy || failed || filter || !targets.length) return;
    setOperation({ action: restore ? 'restore' : 'takeover', targets,
      skipped: all.filter(a => a.id !== 'antigravity' && !targets.includes(a)) });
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
      setApplied({ results, action, conflicts: operation.skipped?.filter(a => a.state === 'conflict') ?? [] });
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
    const antigravity = a.id === 'antigravity';
    const review = antigravity && bridge?.state.status === 'external_drift' && !bridge.state.configInvalid;
    const disabled = busy || (needsSetup && !active(a)) || (antigravity ? api.sandbox || !!bridge?.state.configInvalid : !primary || failed);
    const warns = a.state === 'conflict' || (!!a.issue && a.issue !== 'missing' && a.issue !== 'unsupported');
    const kind = a.kind === 'shared' ? (zh ? '桌面与 CLI 共用' : 'Desktop & CLI') :
      a.kind === 'desktop' ? (zh ? '桌面端' : 'Desktop') : (zh ? '命令行' : 'CLI');
    const note = antigravity ? (zh ? '独立管理 · 全部槽位' : 'Separate bridge · All slots')
      : a.state === 'added' ? (zh ? '默认不变' : 'Default unchanged') : undefined;
    const label = antigravity ? (zh ? '管理网关接入' : 'Manage bridge')
      : primary ? actionTitle(primary, zh) : agentStatus(a, zh);
    const expanded = focused === a.id;
    const toggleHint = () => focus(expanded ? undefined : a.id);
    const undo = a.state === 'added' && primary === 'restore';
    const setup = primary === 'add' || primary === 'restore';
    const hintId = 'agent-hint-' + a.id;
    return <div key={a.id} className="agent-row" data-agent-row={a.id} data-selected={expanded} data-state={a.state}
      onClick={event => { if (isRowSurface(event)) toggleHint(); }}>
      <AgentPoster id={a.id}/>
      <button type="button" data-agent="focus" aria-expanded={expanded} className="agent-focus"
        aria-controls={expanded ? hintId : undefined} onClick={toggleHint}>
        <AgentLogo id={a.id}/>
        <span title={[a.name,kind,note,a.model].filter(Boolean).join(' · ')}><strong>{a.name}</strong><small>{[kind, note, a.model].filter(Boolean).join(' · ')}</small>
        </span>
      </button>
      {antigravity && bridge?.restart && !review && !warns ?
        <button type="button" className="agent-status agent-restart" data-agent="restart" data-tone="warn"
          onClick={bridge.restart} aria-haspopup="dialog" aria-label={zh ? '查看 Antigravity 重启提示' : 'Review Antigravity restart'}>
          {zh ? '待重启' : 'Restart pending'}
        </button>
        : <span className="agent-status" data-tone={warns ? 'warn' : active(a) ? a.verified ? 'ok' : 'set' : ''}>
        {review ? (zh ? '待核对' : 'Review needed')
          : !a.detected && a.state === 'assisted' ? (zh ? '未检测到' : 'Not detected') : agentStatus(a, zh)}
        {pin}
      </span>}
      <button className="icon-button" data-agent="details" aria-haspopup="dialog"
        aria-label={a.name + (zh ? ' · 详情和操作' : ' · Details and actions')} disabled={busy}
        onClick={() => setDetails(a)}><Ellipsis size={17}/></button>
      {review ? <button type="button" data-agent="review" className="agent-setup"
        disabled={busy || bridge.busy || api.sandbox} aria-haspopup="dialog" onClick={bridge.toggle}
        aria-label={zh ? '核对 Antigravity 配置' : 'Review Antigravity configuration'}>
        {zh ? '核对' : 'Review'}
      </button> : !antigravity && (a.state === 'assisted' || a.state === 'added' || !primary || primary === 'add') ?
        <button type="button" data-agent="setup" data-agent-action={undo ? 'undo' : primary ?? 'info'} className="agent-setup"
          disabled={busy || (setup && failed) || (primary === 'add' && needsSetup)} aria-haspopup="dialog"
          aria-label={undo ? (zh ? '撤销添加 ' : 'Undo addition of ') + a.name : setup ? a.name + ' · ' + label : undefined}
          onClick={() => {
            if (primary === 'add' || primary === 'restore') begin(a, primary);
            else setDetails(a);
          }}>
          {a.state === 'assisted' ? (zh ? '向导' : 'Guide') :
           primary === 'add' ? (zh ? '添加' : 'Add') : undo ? (zh ? '撤销' : 'Undo') : (zh ? '查看' : 'View')}
        </button> :
      <button className="agent-switch" data-agent="toggle" role="switch" aria-checked={a.state === 'managed'}
        aria-label={a.name + ' · ' + label} title={disabled ? a.hint?.[zh ? 'zh' : 'en'] ?? agentStatus(a, zh) : label}
        aria-haspopup="dialog" disabled={disabled} onClick={() => {
          if (antigravity) bridge?.toggle();
          else if (primary) begin(a, primary);
        }}/>}
      {expanded && <small id={hintId} className="agent-row-hint">{a.name} · {a.hint?.[zh ? 'zh' : 'en'] ?? agentStatus(a,zh)}</small>}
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
        {openRoutes && <button type="button" className="text-button agent-routes" data-agent="routes" onClick={openRoutes}>
          <Route size={15}/>{zh ? '模型编排' : 'Models'}<ArrowUpRight size={13}/>
        </button>}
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
      <span>{zh ? '先配置一个可用槽位。已有备份仍可还原。' : 'Clients need a slot. Existing backups can still be restored.'}</span>
      <button type="button" className="secondary-button" onClick={configure} data-agent="configure">
        {hasProviders === false ? (zh ? '添加供应商' : 'Add provider') : (zh ? '配置槽位' : 'Configure slots')}
      </button>
    </div>}
    {saving && <p role="status" className="agent-info">{zh ? '正在应用变更…' : 'Applying changes…'}</p>}
    {applied && <AgentOutcome outcome={applied} clients={items ?? []} sandbox={api.sandbox}
      busy={busy} refresh={refresh} dismiss={() => setApplied(undefined)}/>}
    <AgentList key={String(api.sandbox)} clients={all} filter={filter} loading={!items && !failed} failed={failed}
      sandbox={api.sandbox} restart={!!bridge?.restart} manual={manual} row={row}
      clear={() => { setSearch(''); focus(undefined); }}/>
    <div className="agent-footer">
      <span><ShieldCheck size={15}/>{zh ? '已配置后，首个成功请求才算验证通过。' : 'Verification requires a successful request after setup.'}</span>
      {!filter && !!(on.length || off.length) && <details className="agent-bulk">
        <summary data-agent="batch-menu">{zh ? '批量操作' : 'Batch actions'}<ChevronDown size={13}/></summary>
        <BatchControls managed={on.length} remaining={off.length} disabled={busy || failed}
          needsSetup={needsSetup} preview={batch}/>
      </details>}
      <button data-agent="cc-switch" className="text-button" onClick={ccSwitch}>
        <Layers size={15}/>{zh ? '导入到 CC Switch' : 'Import to CC Switch'}<ArrowUpRight size={14}/>
      </button>
    </div>
    {details && <AgentDetails agent={details} sandbox={api.sandbox} reveal={api.revealBackup} close={() => setDetails(undefined)}
      disabled={failed || busy} start={action => {
        if (needsSetup && writing(action)) {setDetails(undefined); configure?.();}
        else begin(details, action);
      }} manual={manual} ccSwitch={ccSwitch}/>}
    {operation && <AgentPreview operation={operation} api={api} routes={routes} openRoutes={openRoutes}
      cancel={() => setOperation(undefined)} apply={(id, action) => void apply(id, action)}/>}
  </div>;
}

function clientStep(a: AgentInfo, action: Action, zh: boolean) {
  const steps: string[] = [];
  if (a.restart) {
    if (a.id === 'openclaw') steps.push(zh ? '重启 OpenClaw Gateway' : 'Restart the OpenClaw Gateway');
    else if (a.id === 'pi') steps.push(zh ? '重新打开桌面端或新建会话' : 'Reopen the desktop app or start a new session');
    else if (a.kind === 'desktop') steps.push(zh ? '完全退出后重新打开' : 'Quit and reopen the app');
    else if (a.kind === 'cli') steps.push(zh ? '重启 CLI 并新建会话' : 'Restart the CLI and start a new session');
    else steps.push(zh ? '重新打开客户端并新建会话' : 'Reopen the client and start a new session');
  }
  if (writing(action) && a.id === 'copilot') steps.push(zh ? '在 /model 选择 mirage/primary' : 'Select mirage/primary in /model');
  else if (writing(action) && a.id === 'codebuddy') steps.push(zh ? '在 /model 确认选用 Mirage' : 'Confirm Mirage in /model');
  else if (action === 'add') steps.push(zh ? '手动选择 Mirage' : 'Select Mirage manually');
  return steps.join(zh ? '，再' : '. ');
}

export function AgentOutcome({ outcome, clients, sandbox, busy, refresh, dismiss }: {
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
    else if (a && !sandbox && action !== 'forget' && a.id !== 'antigravity') {
      if (verify && active(a) && a.verified && !a.issue) { verified++; continue; }
      const step = clientStep(a, action, zh);
      if (step) steps.set(step, [...(steps.get(step) ?? []), a.name]);
    }
  }
  const pending = verify && verified < done;
  const caution = !results.length || !!missed;
  return <div ref={result} className={'agent-result ' + (caution ? 'agent-caution' : 'agent-info')} data-agent="result">
    <div role="status" className="agent-result-body">
      {!results.length ? <strong>{zh ? '无法确认操作结果，请刷新核对。' : 'Outcome unconfirmed. Refresh to check.'}</strong>
        : <strong>{zh ? '已完成 ' + done + ' 项' : done + ' completed'}
          {!!missed && (zh ? ' · 跳过或未完成 ' + missed + ' 项' : ' · ' + missed + ' skipped or incomplete')}
          {!!verified && (zh ? ' · 请求已验证 ' + verified + '/' + done : ' · Requests verified ' + verified + '/' + done)}
        </strong>}
      {!!done && action === 'forget' && <div>{zh ? '当前文件未改动，请手动检查客户端配置。' : 'Files were left unchanged. Check the client settings manually.'}</div>}
      {!!done && action !== 'forget' && sandbox && <div>{zh ? '仅更新了隔离目录，真实客户端不受影响。' : 'Only sandbox files changed. Your clients are unaffected.'}</div>}
      {[...steps].map(([step, names]) => <div className="agent-result-step" key={step}>{names.join(zh ? '、' : ', ')} · {step}</div>)}
      {pending && <div>{action === 'add' && (zh ? '原默认模型不变。' : 'Your default model is unchanged. ')}
        {zh ? '请在客户端通过 Mirage 发送一次请求，再刷新验证。' : 'Send a request through Mirage from the client, then refresh to verify.'}</div>}
      {[...grouped].map(([issue, names]) => <div key={issue}>{names.join(', ')} · {issueLabel(issue, zh)}</div>)}
    </div>
    <div className="agent-result-actions">
      {(pending || caution) && <button type="button" className="text-button" data-agent="result-refresh" disabled={busy} onClick={refresh}>
        <RefreshCw size={14} className={busy ? 'agent-spin' : ''}/>
        {pending ? (zh ? '刷新验证' : 'Refresh to verify') : (zh ? '刷新状态' : 'Refresh status')}
      </button>}
      <button type="button" className="text-button" data-agent="result-dismiss" onClick={dismiss}>{zh ? '知道了' : 'Got it'}</button>
    </div>
  </div>;
}

export function AgentDetails({ agent: a, close, disabled, start, manual, ccSwitch, reveal, sandbox }: {
  reveal?: AgentAPI['revealBackup']; sandbox?: boolean;
  agent: AgentInfo; close: () => void; disabled: boolean; start: (action: Action) => void;
  manual: () => void; ccSwitch: () => void;
}) {
  const lang = useLang();
  const zh = lang === 'zh';
  const [missing, setMissing] = useState(false);
  const assisted = a.state === 'assisted' || !a.actions.length;
  const actions = (['takeover', 'add', 'restore', 'forget'] as const).filter(action =>
    a.actions.includes(action) && (a.state === 'conflict' ? action === 'forget' || action === 'restore' : action !== 'forget'));
  return <Prompt title={a.name} close={close}>
    <div className="agent-dialog" data-agent="info">
      <strong>{agentStatus(a, zh)}{a.model && ' · ' + a.model}</strong>
      {!!a.issue && <p className="agent-caution">{issueLabel(a.issue, zh)}</p>}
      {a.state === 'added' && <p>{zh ? '如果已手动选用此模型，请先在客户端切回原模型，再恢复配置。'
        : 'If you selected this model manually, switch back in the client before restoring.'}</p>}
      {a.hint && <p>{a.hint[lang]}</p>}
      {!!a.files.length && <div className="agent-file-list">{a.files.map(f => <code key={f}>{f}</code>)}</div>}
      {!sandbox && active(a) && a.id !== 'antigravity' && <p>{a.verified
        ? zh ? '本机网关已收到此客户端独立密钥的成功请求。' : 'The gateway recorded a successful request using this client key.'
        : zh ? '请在客户端通过 Mirage 发送一次请求，再刷新验证。'
          : 'Send a request through Mirage from the client, then refresh to verify.'}</p>}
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
          {!['qoder', 'qoder-cn', 'codebuddy'].includes(a.id) &&
            <button className="secondary-button" onClick={ccSwitch}>CC Switch</button>}
        </>}
        {actions.map(action => <button key={action} className="secondary-button" data-agent={action} disabled={disabled}
          onClick={() => start(action)}>{active(a) && writing(action)
            ? (zh ? '更换槽位 / 重签 · ' : 'Change slot or reissue · ') + actionTitle(action, zh)
            : actionTitle(action, zh, a.state === 'added')}…</button>)}
        <button className="secondary-button" data-agent="close" onClick={close}>{zh ? '关闭' : 'Close'}</button>
      </div>
    </div>
  </Prompt>;
}

export function matchesPlan(plan: AgentPlan, request: AgentRequest) {
  const same = (ids: AgentId[]) => ids.length === request.ids.length &&
    new Set(ids).size === ids.length && ids.every(id => request.ids.includes(id));
  return !!plan.id && plan.request.action === request.action && plan.request.model === request.model &&
    same(plan.request.ids) && same(plan.items.map(item => item.id));
}

export function AgentPreview({ operation, api, routes, cancel, apply, openRoutes }: {
  openRoutes?: () => void;
  operation: Operation; api: AgentAPI; routes: Routes; cancel: () => void; apply: (id: string, action: Action) => void;
}) {
  const lang = useLang();
  const zh = lang === 'zh';
  const { targets, skipped } = operation;
  const [action, setAction] = useState(operation.action);
  const desktop = !skipped && targets[0]?.id === 'claude-desktop';
  const undo = !skipped && action === 'restore' && targets[0]?.state === 'added';
  const chooseMode = !skipped && targets[0]?.actions.includes('add') && targets[0].actions.includes('takeover');
  const options = agentModels(routes).filter(o => !desktop || supportsClaudeDesktopModel(o.id));
  const current = targets.length === 1 && targets[0]?.model;
  const [model, setModel] = useState(() => options.find(o => o.id === current)?.id ??
    options.find(o => o.preferred)?.id ?? options[0]?.id ?? '');
  const [risk, acknowledge] = useState(false);
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<{ request: AgentRequest; plan?: AgentPlan }>();
  const needsModel = writing(action);
  const valid = !needsModel || options.some(o => o.id === model);
  const request = useMemo<AgentRequest>(() => ({
    ids: targets.map(a => a.id), action, ...(needsModel ? { model } : {}),
  }), [targets, action, needsModel, model]);
  useEffect(() => {
    if (!valid) return;
    let live = true;
    setResult(undefined);
    void api.preview(request).then(plan => {
      if (live) setResult({ request, plan: matchesPlan(plan, request) ? plan : undefined });
    }).catch(() => { if (live) setResult({ request }); });
    return () => { live = false; };
  }, [api, request, valid, retry]);
  const plan = result?.request === request ? result.plan : undefined;
  const ready = plan?.items.filter(item => item.ok) ?? [];
  const blocked = plan?.items.filter(item => !item.ok) ?? [];
  const eligible = ready.length;
  const conflicts = skipped?.filter(a => a.state === 'conflict') ?? [];
  const unchanged = skipped?.filter(a => a.state !== 'conflict') ?? [];
  const missed = blocked.length + conflicts.length;
  const allow = valid && eligible > 0 && (action !== 'forget' || risk);
  const title = skipped
    ? action === 'restore' ? (zh ? '预览批量恢复' : 'Preview batch restore') : (zh ? '预览批量接管' : 'Preview batch setup')
    : (needsModel ? (zh ? '接入' : 'Set up') : actionTitle(action, zh, undo)) + ' · ' + targets[0]?.name;
  return <Prompt title={title} close={cancel}>
    <div className="agent-dialog" data-agent="preview" data-batch={!!skipped}>
      <div className="agent-preview-body">
        {api.sandbox && <p className="agent-info">{zh ? '仅修改隔离目录下的客户端配置。' : 'Affects sandbox client files only.'}</p>}
        {!needsModel && action === 'restore' && targets.some(a => a.state === 'added') &&
          <p className="agent-caution">{zh ? '若已手动选用 Mirage，请先切回原模型。恢复后该客户端的 Mirage 密钥会失效。'
            : 'Switch back to your original model first. Restoring revokes this client’s Mirage key.'}</p>}
        {needsModel ? <>
          {chooseMode && <fieldset data-agent="mode" className="agent-modes">
            <legend>{zh ? '接入方式' : 'Setup mode'}</legend>
            {(['takeover', 'add'] as const).map(mode => (
              <label key={mode}>
                <input type="radio" name="agent-mode" value={mode} checked={action === mode} onChange={() => setAction(mode)}/>
                <strong>{actionTitle(mode, zh)}</strong>
                <small>{mode === 'takeover'
                  ? desktop ? (zh ? '切换到第三方模式，启用 Mirage 配置。' : 'Activate Mirage in third-party mode.')
                    : (zh ? '默认使用 Mirage，关闭接管可还原。' : 'Use Mirage by default. Switch off to restore.')
                  : desktop ? (zh ? '保存 Mirage 配置，当前连接不变。' : 'Save the Mirage profile without switching.')
                    : (zh ? '保留原默认模型，需要时再选 Mirage。' : 'Keep your default and select Mirage when needed.')}</small>
              </label>
            ))}
          </fieldset>}
          {desktop && <p className="agent-info">{zh
            ? '请先退出 Claude Desktop。两种方式都经 Mirage 网关，支持以 claude-sonnet-、claude-opus-、claude-haiku- 或 claude-fable- 开头的模型 ID，可带 anthropic/ 前缀。'
            : 'Quit Claude Desktop first. Both modes use the Mirage gateway. IDs must start with claude-sonnet-, claude-opus-, claude-haiku- or claude-fable-, optionally prefixed with anthropic/.'}</p>}
          <div className="agent-terms">
            {!chooseMode && <p>{action === 'add'
              ? (zh ? '保留当前默认模型，按需选择 Mirage。可在列表中撤销添加。' : 'Add Mirage and keep the current default. Undo the addition from the list.')
              : (zh ? '默认使用 Mirage。关闭接管时还原原配置。' : 'Use Mirage by default. Switch off to restore the original settings.')}</p>}
            <small>{zh ? '每个客户端使用独立密钥。' : 'Each client uses a separate key.'}</small>
            <small>{zh ? '原配置仅备份在本机，可能含已有凭据。账号与订阅仍由原客户端管理。'
              : 'Original settings are backed up on this device and may contain credentials. Accounts and subscriptions stay with the client.'}</small>
            <small>{zh ? '后续请求经本机网关转发给所选槽位的上游，可能产生费用。'
              : 'The local gateway sends future requests to the selected slot’s providers. Charges may apply.'}</small>
          </div>
          {targets.some(active) && <p className="agent-caution">{zh ? '将重新签发独立密钥，旧密钥失效。'
            : 'This reissues the client key and invalidates the previous one.'}</p>}
          <label className="agent-model">{zh ? '授权槽位' : 'Allowed slot'}
            <select data-agent="model" value={valid ? model : ''} disabled={!options.length} onChange={event => setModel(event.target.value)}>
              {!valid && <option value="">{zh ? '请选择有效槽位' : 'Select a valid slot'}</option>}
              {options.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
            </select>
          </label>
          {!options.length && <p role="alert" className="agent-caution">{desktop
            ? (zh ? '没有兼容的槽位。请在「模型编排」添加符合要求的 Claude 模型，仅修改显示名称无效。'
              : 'No compatible slots. Add a supported Claude model in Model orchestration. Renaming a slot will not change its ID.')
            : (zh ? '请先在「模型编排」添加可用槽位。' : 'Add a slot in Model orchestration first.')}</p>}
        </> : action === 'forget' ? <p className="agent-caution" role="alert">{zh
          ? '此操作不可撤销。将吊销独立密钥并删除原配置备份，当前文件保持不变。客户端可能继续指向失效的密钥，需要手动修复。'
          : 'This cannot be undone. Forgetting revokes the key and deletes the original backup. Current files stay unchanged and may still reference a revoked key. Manual repair may be necessary.'}</p>
          : <p>{zh ? '将恢复接入前的原始配置并吊销专用密钥。存在外部修改的客户端会跳过。'
            : 'Restore the original configuration and revoke each client key. Clients with external changes will be skipped.'}</p>}
        {!!conflicts.length && <div className="agent-conflicts">
          {conflicts.map(a => <p key={a.id} className="agent-issue"><CircleAlert size={14}/>
            <span>{zh ? '跳过 · ' : 'Skipped · '}{a.name}　{issueLabel(a.issue ?? 'conflict', zh)}</span></p>)}
        </div>}
        {valid && (plan ? <div className="agent-changes">
          {[...blocked, ...ready].map(item => {
            const target = targets.find(a => a.id === item.id)!;
            const files = item.files.map(file => <code key={file}>{file}</code>);
            const hint = needsModel && !desktop && target.hint && <small>{target.hint[lang]}</small>;
            if (skipped) return <details key={item.id} data-agent-plan={item.id} data-eligible={item.ok} open={!item.ok}>
              <summary>
                <ChevronDown size={14}/><strong>{target.name}</strong>
                <span>{item.ok ? (zh ? item.files.length + ' 个文件' : item.files.length + (item.files.length === 1 ? ' file' : ' files'))
                  : zh ? '跳过' : 'Skipped'}</span>
              </summary>
              {!item.ok && <small className="agent-issue">{issueLabel(item.issue, zh)}</small>}
              {files}{hint}
            </details>;
            return <div key={item.id} data-agent-plan={item.id} data-eligible={item.ok}>
              <strong>{target.name}</strong>
              <span>{item.ok ? actionTitle(action, zh) : (zh ? '跳过 · ' : 'Skipped · ') + issueLabel(item.issue, zh)}</span>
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
          {zh ? '我了解原备份会永久删除，无法再通过 Mirage 恢复。' : 'I understand the backup will be permanently deleted and Mirage cannot restore it.'}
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
              {undo ? actionTitle(action, zh, true) : confirmLabel(action, zh, skipped && plan ? eligible : undefined)}
            </button>}
      </div>
    </div>
  </Prompt>;
}
