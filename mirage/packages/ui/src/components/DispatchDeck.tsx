import { ManualPermissions } from './ManualPermissions';
import { useCallback, useEffect, useId, useMemo, useReducer, useRef, useState } from 'react';
import {
  AlignLeft, ChartNoAxesCombined, Braces, Check, CheckCheck, CircleAlert, CircleX, Clipboard, Clock3, Cloud,
  FileOutput, History, LoaderCircle, Monitor, Play, RefreshCw, Sparkles,
  ClipboardCheck, Columns3, Plus, SquarePen, Terminal, X,
} from 'lucide-react';
import type { DispatchAPI, DispatchKind, DispatchRoute, DispatchTask } from '../api/client';
import {
  checkInput, pinnedRoute, reasonText, runOnce, stateName, taskName, taskState, textLimit,
  canReview, dispatchPlan, executorName, executorReady, routeLimit, validSelection,
  type Executor, type Runtime, type Submission, type ModelSubmission,
} from '../dispatch';
import { useLang, type Lang } from '../i18n';
import { Prompt } from './Workspace';
import { RouteAdvisor } from './RouteAdvisor';
import { referenceCost } from '../dispatch-advice';
import { BriefTools } from './DispatchBrief';
import { CheckBadge, CheckEditor, checkResult, compileCheck, manualReview, type Check as LocalCheck } from './DispatchChecks';
import { CompareResults, type Receipt } from './DispatchCompare';
import './dispatch.css';
import './dispatch-editor.css';

const kinds = ['prompt', 'review', 'summarize', 'count', 'json'] as const;
const emptyRoutes: DispatchRoute[] = [];
const icons: Record<string, typeof SquarePen> = { prompt: SquarePen, review: ClipboardCheck, count: AlignLeft, json: Braces, summarize: Sparkles };
interface EditorProps {
  // Deliberate edits only. Never carry over routes, approval, or a copied brief.
  draftMemory?: {current: Partial<Record<DispatchKind, string>>};
  initialKind?: DispatchKind;
  initialText?: string;
  showQueue?: (id?: string) => void;
  configure?: () => void;
  hasProviders?: boolean;
  showStats?: () => void;
}
type Review = { task: DispatchTask; accept: boolean };
type Busy = 'refresh' | 'get' | 'run' | 'review';
type Failure = 'read' | 'run' | 'summary' | 'review' | 'route';

function timeOf(task: DispatchTask, lang: Lang) {
  return new Date(task.createdAt).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
}

function useDispatch(api: DispatchAPI) {
  const [runtime, setRuntime] = useState<Runtime>();
  const [history, setHistory] = useState<DispatchTask[]>();
  const [detail, setDetail] = useState<DispatchTask>();
  const [batch, setBatch] = useState<Receipt[]>([]);
  const [checks, setChecks] = useState(new Map<string, LocalCheck>());
  const [busy, setBusy] = useState<Busy>();
  const [failure, setFailure] = useState<Failure>();
  const revision = useRef(0);
  const locked = useRef(false);

  // Invalidate pending history and detail reads before an explicit action.
  const refresh = useCallback(async (selected?: string, quiet = false) => {
    if (locked.current) return;
    const id = ++revision.current;
    if (!quiet) {
      setBusy('refresh');
      setFailure(undefined);
    }
    const [status, rows] = await Promise.allSettled([api.status(), api.list()]);
    if (id !== revision.current) return;
    setRuntime(status.status === 'fulfilled' ? status.value : { available: false, routes: [] });
    if (rows.status === 'fulfilled') setHistory(rows.value);
    else setFailure(previous => previous ?? 'read');
    if (selected) {
      try {
        const task = await api.get(selected);
        if (id === revision.current) setDetail(task);
      } catch {
        if (id === revision.current) {
          setDetail(undefined);
          setFailure('read');
        }
      }
    }
    if (id === revision.current) setBusy(undefined);
  }, [api]);

  useEffect(() => {
    void refresh();
    return () => { revision.current++; };
  }, [refresh]);

  useEffect(() => {
    if (busy) return;
    return api.onChange?.(() => void refresh(detail?.id, true));
  }, [api, busy, detail?.id, refresh]);

  const select = async (task: DispatchTask) => {
    if (locked.current) return;
    const id = ++revision.current;
    setFailure(undefined);
    setDetail(task);
    setBusy('get');
    try {
      const data = await api.get(task.id);
      if (id === revision.current) setDetail(data);
    } catch {
      if (id === revision.current) {
        setDetail(undefined);
        setFailure('read');
      }
    } finally {
      if (id === revision.current) setBusy(undefined);
    }
  };

  const execute = async (command: Submission | Review, check?: LocalCheck) => {
    if (locked.current) return;
    const reviewing = 'task' in command;
    if (reviewing && (!detail || !canReview(detail) || command.task.id !== detail.id ||
      command.task.artifactSha256 !== detail.artifactSha256)) {
      setFailure('review');
      return;
    }
    locked.current = true;
    const id = ++revision.current;
    const current = () => id === revision.current;
    setFailure(undefined);
    setBusy(reviewing ? 'review' : 'run');
    setDetail(undefined);
    if (!reviewing) setBatch([]);
    try {
      const task = reviewing
        ? await api.review(command.task.id, command.accept, command.task.artifactSha256!)
        : await runOnce(api, command, current);
      if (!current()) return;
      if (task && check && !reviewing) {
        // Bind only acknowledged IDs to the reference from this exact submission.
        const ids = Array.isArray(task) ? task.map(row => row.task?.id) : [task.id];
        setChecks(previous => {
          const next = new Map(previous);
          for (const id of ids) if (id) next.set(id, check);
          // The editor only exposes the 30 most recent jobs.
          return next.size > 30 ? new Map([...next].slice(-30)) : next;
        });
      }
      if (Array.isArray(task)) {
        setBatch(task.map(row => ({
          route: row.route, id: row.task?.id,
          executor: row.task ? (row.task.executor === 'claude' ? 'claude' : 'api') : 'routes' in command ? command.executor : undefined,
        })));
        setDetail(task.find(row => row.task?.state === 'review')?.task ?? task.find(row => row.task)?.task);
      } else if (task) setDetail(task);
      else {
        setFailure('route');
        return 'not-sent';
      }
    } catch {
      if (current()) setFailure(reviewing ? 'review' : 'routes' in command ? 'summary' : 'run');
    } finally {
      locked.current = false;
      if (current()) {
        setBusy(undefined);
        // Reconcile with the library, including after a lost receipt. Never resubmit.
        void refresh(undefined, true);
      }
    }
  };

  return { runtime, history, detail, batch, checks, busy, failure, select, execute, refresh: () => refresh(detail?.id) };
}

export default function DispatchDeck({ api, ...props }: EditorProps & { api?: DispatchAPI }) {
  const zh = useLang() === 'zh';
  if (!api || ![api.status, api.list, api.get, api.run, api.review].every(method => typeof method === 'function')) return (
    <div className="dispatch-offline" role="status">
      <CircleAlert size={17} />
      {zh ? '此窗口没有任务调度服务。请使用支持任务调度的 Mirage 桌面版。'
        : 'Dispatch is unavailable in this window. Open a supported version of Mirage desktop.'}
    </div>
  );
  return <DispatchWorkspace api={api} {...props} />;
}

function DispatchWorkspace({ api, configure, hasProviders, showStats, showQueue, draftMemory, initialKind = 'prompt', initialText }: EditorProps & { api: DispatchAPI }) {
  const lang = useLang();
  const zh = lang === 'zh';
  const { runtime, history, detail, batch, checks, busy, failure, select, execute, refresh } = useDispatch(api);
  const [kind, setKind] = useState<DispatchKind>(initialKind);
  // Keep local input separate so switching tools never stages private data for an upstream.
  const [drafts, setDrafts] = useState(() => ({
    count: '', json: '', summarize: '', prompt: '', review: '', ...draftMemory?.current,
    ...(initialText !== undefined ? { [initialKind]: initialText } : {}),
  }));
  const [{ executor, chosen, approval }, updatePlan] = useReducer(dispatchPlan, { executor: 'api', chosen: [undefined] });
  const runButton = useRef<HTMLButtonElement>(null);
  const dismiss = () => updatePlan({ type: 'dismiss' });
  function backToEditor() {
    dismiss();
    // The submit button is disabled while the sheet is open, so the native dialog cannot restore focus.
    requestAnimationFrame(() => runButton.current?.focus({ preventScroll: true }));
  }
  function edit(text: string) {
    dismiss();
    if (draftMemory) draftMemory.current[kind] = text;
    setDrafts(old => ({...old, [kind]:text}));
  }
  const [reject, setReject] = useState<DispatchTask>();
  const [override, setOverride] = useState<DispatchTask>();
  const [reference, setReference] = useState(manualReview);
  const check = useMemo(() => compileCheck(reference), [reference]);
  const validCheck = reference.mode === 'manual' || !!check;
  const detailCheck = detail && checks.get(detail.id);
  const batchCheck = batch.find(row => row.id && checks.has(row.id))?.id;
  const text = drafts[kind];
  const { bytes, issue } = checkInput(text);
  const external = kind !== 'count' && kind !== 'json';
  const routes = runtime?.routes ?? emptyRoutes;
  const ready = executorReady(runtime, executor);
  const locked = busy === 'run' || !!approval;
  const canRun = !busy && !approval && runtime?.available && !issue &&
    (!external || (ready && validCheck && validSelection(routes, chosen)));
  const routeFailure = zh ? '执行方式、路由或单价已变更或不可用。未发送文本，请重新选择并确认。'
    : 'The executor, route or rate changed or is unavailable. Nothing was sent. Choose again and confirm.';
  const messages: Record<Failure, string> = {
    read: zh ? '无法读取任务记录。请刷新后重试。' : 'Could not load task records. Refresh to retry.',
    run: zh ? '未能确认执行结果，请先检查任务历史。' : 'Could not confirm the result. Check task history first.',
    summary: zh ? '未能确认执行结果。请求可能已计费，重新提交前请检查历史。'
      : 'Result unconfirmed. The request may have been billed. Check history before submitting again.',
    review: zh ? '未能确认验收状态。请重新打开这条任务核对。' : 'Could not confirm the review. Reopen the task to check its status.',
    route: routeFailure,
  };
  const placeholders = {
    prompt: zh ? '说明任务目标、限制条件和交付格式，然后附上需要处理的文本。' : 'Describe the task, constraints and expected format. Include the text to work on.',
    review: zh ? '粘贴需要审阅的文本。发送前请移除敏感信息。' : 'Paste the text to review. Remove sensitive information before sending.',
    count: zh ? '粘贴多行文本，跳过空行和只有空白字符的行。' : 'Paste text to count lines that contain more than whitespace.',
    json: zh ? '粘贴单个 JSON 值，按键名排序并压缩。请勿使用重复键。' : 'Paste a single JSON value to sort keys and compact it. Avoid duplicate keys.',
    summarize: zh ? '粘贴需要总结的文本。发送前请移除敏感信息。' : 'Paste text to summarize. Remove sensitive information before sending.',
  };
  const submit = () => {
    if (!canRun || !runtime) return;
    if (external) {
      updatePlan({ type: 'preview', kind, text, runtime });
    } else void execute({ kind, text });
  };
  return (
    <div className="dispatch-deck">
      <div className="dispatch-toolbar">
        <div className="route-tabs" role="group" aria-label={zh ? '任务类型' : 'Task type'}>
          {kinds.map((value) => {
            const Icon = icons[value] ?? SquarePen;
            return <button key={value} data-dispatch-kind={value} aria-pressed={value === kind}
              disabled={locked} onClick={() => {
                if (value !== kind) { dismiss(); setReference(manualReview); setKind(value); }
              }}>
              <Icon size={15} />{taskName(value, lang)}
            </button>;
          })}
        </div>
        <div className="dispatch-runtime">
          {showStats && <button type="button" className="text-button" data-dispatch="stats" disabled={!!busy} onClick={showStats}>
            <ChartNoAxesCombined size={15} /> {zh ? '用量与统计' : 'Usage & stats'}
          </button>}
          <i className={'signal' + (runtime?.available ? '' : ' inactive')} />
          <span className="dispatch-version">Agent Dispatch{runtime?.version && ' · ' + runtime.version}</span>
          <button className="icon-button" data-dispatch="refresh" disabled={!!busy}
            aria-label={zh ? '刷新服务和历史' : 'Refresh service and history'} onClick={() => void refresh()}>
            <RefreshCw size={15} className={busy === 'refresh' ? 'dispatch-spin' : ''} />
          </button>
        </div>
      </div>
      <ManualPermissions runtime={runtime} refresh={refresh} disabled={!!busy}/>
      {runtime && !runtime.available && (
        <div role="alert" className="dispatch-offline">
          <CircleAlert size={16} />
          {runtime.incompatible ? (zh ? '调度组件与桌面版版本不匹配，请重新安装同一版本的完整应用。'
            : 'The Dispatch worker is out of date. Reinstall the matching desktop bundle.')
            : zh ? '本机调度服务不可用。请刷新，或重新启动 Mirage 桌面版。'
            : 'Local dispatch is unavailable. Refresh or restart Mirage desktop.'}
        </div>
      )}
      <div className="dispatch-grid">
        <div className="dispatch-work">
          <section className="dispatch-card dispatch-compose" aria-labelledby="dispatch-input-label">
            <div className="dispatch-heading">
              <h2 id="dispatch-input-label">{kind === 'prompt' ? zh ? '任务需求' : 'Task brief' : zh ? '任务输入' : 'Task input'}</h2>
              <span className="dispatch-method" data-external={external}>
                {external ? <Cloud size={14} /> : <Monitor size={14} />}
                {external ? (zh ? '通过 Mirage 调用模型' : 'Model via Mirage') : (zh ? '仅本机运行' : 'Local only')}
              </span>
            </div>
            {kind === 'summarize' && <p>{zh ? '按原文语言提炼要点。只填写原文，执行器会附上固定的摘要指令。'
              : 'Paste the source only. A fixed instruction requests a concise summary in the original language.'}</p>}
            {kind === 'review' && <p>{zh ? '按原文语言检查事实矛盾、歧义和缺漏。只填写原文，执行器会附上固定的审阅指令。'
              : 'Paste the source only. A fixed instruction requests a review of inconsistencies, ambiguity and missing information.'}</p>}
            <div className="dispatch-editor">
              <textarea aria-labelledby="dispatch-input-label" aria-describedby="dispatch-storage dispatch-input-status"
                key={kind} data-dispatch="input" placeholder={placeholders[kind]} value={text}
                spellCheck={false} autoCorrect="off" autoCapitalize="off" autoComplete="off"
                readOnly={locked} onChange={e => edit(e.target.value)} />
              <div id="dispatch-input-status" className="dispatch-editor-tools">
                <span className={issue && bytes > 0 ? 'dispatch-warning' : ''}>
                  {bytes.toLocaleString(lang)} / {textLimit.toLocaleString(lang)} B
                  {issue === 'size' && (zh ? ' · 超出上限' : ' · Over limit')}
                  {issue === 'invalid' && (zh ? ' · 含无效字符' : ' · Invalid character')}
                  {issue === 'empty' && bytes > 0 && (zh ? ' · 仅含空白' : ' · Whitespace only')}
                </span>
                <div className="dispatch-brief-tools">
                  <BriefTools key={kind} kind={kind} text={text} change={edit} disabled={locked}/>
                  <button className="text-button" disabled={!text || locked} onClick={() => edit('')}>
                    {zh ? '清空输入' : 'Clear input'}
                  </button>
                </div>
              </div>
            </div>
            {external && <>
              <ExecutorPicker value={executor} runtime={runtime} disabled={locked}
                choose={next => updatePlan({ type: 'executor', executor: next })} />
              <RoutePicker routes={routes} chosen={chosen} busy={locked || !ready}
                choose={next => updatePlan({ type: 'routes', chosen: next })} />
              <RouteAdvisor key={kind + executor} api={api} routes={routes} bytes={bytes} kind={kind}
                executor={executor} disabled={locked || !ready} onChoose={route => {
                  const selected = pinnedRoute(routes, route);
                  if (selected && ready && !locked) updatePlan({ type: 'routes', chosen: [selected] });
                }} />
              {runtime?.available && !routes.length && <p className="dispatch-warning" role="status">
                {zh ? '没有可用的固定路由。请检查本机网关和「模型编排」中的直连槽位，或使用本地工具。'
                  : 'No pinned route available. Check the gateway and direct slots in Model orchestration, or use a local tool.'}
                {configure && <button className="text-button" type="button" onClick={configure} data-dispatch="configure">
                  {hasProviders === false ? (zh ? '添加供应商' : 'Add provider') : (zh ? '模型编排' : 'Model orchestration')}
                </button>}
              </p>}
              <CheckEditor reference={reference} valid={validCheck} disabled={locked} change={setReference}/>
            </>}
            <div className="dispatch-actions">
              <p id="dispatch-storage">
                {zh ? '运行后，完整输入和结果保存在本机独立任务库。'
                  : 'Full inputs and results are saved in a separate task library on this device.'}
                {external && <strong>{zh ? '原文将发给所选供应商，每条路由可能单独计费。'
                  : 'Selected providers receive the full text. Each route may incur charges.'}</strong>}
              </p>
              <button ref={runButton} className="primary-button" data-dispatch="run" disabled={!canRun}
                aria-haspopup={external ? 'dialog' : undefined} onClick={submit}>
                {busy === 'run' ? <LoaderCircle className="dispatch-spin" size={15} /> : <Play size={14} />}
                {busy === 'run' ? (zh ? '运行中' : 'Running') : external ? (zh ? '检查并发送…' : 'Review request…') : (zh ? '本机运行' : 'Run locally')}
              </button>
            </div>
          </section>
          {failure && <p role="alert" className="dispatch-offline"><CircleAlert size={15} />{messages[failure]}</p>}
          {!!batch.length && <BatchResults rows={batch} current={detail} history={history ?? []}
            busy={!!busy} select={select} showQueue={showQueue} api={api} check={batchCheck ? checks.get(batchCheck) : undefined}/>}
          <DispatchResult key={detail?.id} task={detail} busy={busy} available={!!runtime?.available} showQueue={showQueue}
            check={detailCheck} review={(task, accept) => {
              if (!accept) setReject(task);
              else if (detailCheck && checkResult(task, detailCheck) !== 'match') setOverride(task);
              else void execute({ task, accept });
            }}/>
        </div>
        <DispatchHistory history={history} current={detail?.id} busy={!!busy} failed={failure === 'read'} select={select} />
      </div>
      {approval && <SummaryApproval input={approval} cancel={backToEditor} checkMode={check?.mode}
        invalid={!ready || !validSelection(routes, approval.routes) ? routeFailure : undefined} confirm={() => {
          dismiss();
          void execute(approval, check).then(result => {
            if (result !== 'not-sent') setReference(manualReview);
          });
        }} />}
      {override && <Prompt title={zh ? '参考未匹配，仍要通过？' : 'Approve despite a failed check?'} close={() => setOverride(undefined)}>
        <p>{zh ? '这份结果未通过本机对照。确认后将按人工验收通过记录。'
          : 'This output did not pass the local check. Confirmation records a manual acceptance.'}</p>
        <div className="dispatch-dialog-actions">
          <button className="secondary-button" onClick={() => setOverride(undefined)}>{zh ? '返回核对' : 'Go back'}</button>
          <button data-dispatch="confirm-override" className="secondary-button dispatch-reject" onClick={() => {
            setOverride(undefined);
            void execute({ task: override, accept: true });
          }}>{zh ? '仍然通过' : 'Approve anyway'}</button>
        </div>
      </Prompt>}
      {reject && <Prompt title={zh ? '驳回这份结果？' : 'Reject this result?'} close={() => setReject(undefined)}>
        <p>{zh ? '驳回后将移除这份结果，保留任务记录。此操作无法撤销。'
          : 'Rejecting removes the result and keeps the task record. This cannot be undone.'}</p>
        <div className="dispatch-dialog-actions">
          <button className="secondary-button" onClick={() => setReject(undefined)}>{zh ? '取消' : 'Cancel'}</button>
          <button data-dispatch="confirm-reject" className="secondary-button dispatch-reject" onClick={() => {
            setReject(undefined);
            void execute({ task: reject, accept: false });
          }}>{zh ? '驳回并移除结果' : 'Reject and remove'}</button>
        </div>
      </Prompt>}
    </div>
  );
}

function sessionNote(zh: boolean) {
  return zh ? '由本机受管的 Claude Code 执行。每条路由使用独立空白会话，仅一轮，不启用工具。'
    : 'Managed Claude Code runs locally. Each route gets a fresh session, one turn and no tools.';
}

export function ExecutorPicker({ value, runtime, disabled, choose }: {
  value: Executor; runtime?: Runtime; disabled: boolean; choose: (executor: Executor) => void;
}) {
  const lang = useLang();
  const zh = lang === 'zh';
  const group = useId();
  const claude = executorReady(runtime, 'claude');
  const restricted = value === 'api' ? runtime?.dispatchAPI === false : runtime?.dispatchClaude === false;
  const note = !runtime ? (zh ? '正在检测执行方式…' : 'Checking executors…')
    : !runtime.available ? (zh ? '请在调度服务恢复后刷新。' : 'Refresh when dispatch is available.')
    : restricted ? (zh ? '此执行方式已关闭。在上方「手动调试权限」中开启。' : 'This executor is off. Enable it under Manual test permissions above.')
    : runtime.dispatchClaude === false ? (zh ? 'Claude Code 已在「手动调试权限」中关闭。' : 'Claude Code is off under Manual test permissions.')
    : !claude ? (zh ? '未检测到可受管的 Claude Code。安装后请刷新。'
      : 'No compatible Claude Code installation found. Refresh after installing it.')
    : value === 'claude' ? sessionNote(zh)
    : (zh ? 'Mirage 直接调用所选供应商的 API。' : 'Mirage calls the selected provider APIs directly.');
  return (
    <div className="dispatch-executor">
      <div className="dispatch-heading">
        <strong id={group}>{zh ? '执行方式' : 'Executor'}</strong>
        <div className="dispatch-executor-options" role="radiogroup" aria-labelledby={group} aria-describedby={group + '-note'}>
          {(['api', 'claude'] as const).map(option => (
            <label key={option}>
              <input type="radio" name={group} data-dispatch={'executor-' + option} value={option}
                checked={value === option} disabled={disabled || !executorReady(runtime, option)}
                onChange={() => choose(option)} />
              {option === 'claude' ? <Terminal size={14} /> : <Cloud size={14} />}
              {executorName(option, lang)}
            </label>
          ))}
        </div>
      </div>
      <p id={group + '-note'} aria-live="polite" data-dispatch="executor-note"
        className={value === 'claude' && !claude ? 'dispatch-warning' : undefined}>{note}</p>
    </div>
  );
}

export function RoutePicker({ routes, chosen, choose, busy }: {
  routes: DispatchRoute[]; chosen: (DispatchRoute | undefined)[];
  choose: (next: (DispatchRoute | undefined)[]) => void; busy: boolean;
}) {
  const zh = useLang() === 'zh';
  const add = chosen.length < routeLimit && chosen.length < routes.filter(route => !route.blocked).length &&
    validSelection(routes, chosen);
  const blocked = {
    budget: zh ? '预算限制' : 'Budget limit',
    exhausted: zh ? '额度已用尽' : 'Quota exhausted',
    unavailable: zh ? '暂不可用' : 'Unavailable',
  };
  return (
    <div className="dispatch-picker">
      <div className="dispatch-heading">
        <strong>{zh ? '固定路由' : 'Pinned routes'}</strong>
        <span>{chosen.filter(r => pinnedRoute(routes, r)).length} / {routeLimit}</span>
        <button type="button" data-dispatch="add-route" className="text-button" disabled={!add || busy}
          onClick={() => choose([...chosen, undefined])}><Plus size={14} />{zh ? '添加路由' : 'Add route'}</button>
      </div>
      {!!routes.length && <p>{zh
        ? '每条路由只调用直连槽位的主模型，最多一次。共用网关预算，不触发协同或备援。'
        : 'Each route calls the direct slot’s primary model at most once. Tests share the gateway budget and skip orchestration and failover.'}</p>}
      {chosen.map((route, i) => (
        <div className="dispatch-route" key={i}>
          <span aria-hidden="true">{i + 1}</span>
          <select data-dispatch={i ? 'route-' + (i + 1) : 'route'} value={pinnedRoute(routes, route)?.id ?? ''}
            aria-label={(zh ? '固定路由 ' : 'Pinned route ') + (i + 1)}
            disabled={!routes.length || busy} onChange={(event) => {
              const next = routes.find(r => !r.blocked && r.id === event.target.value);
              choose(chosen.map((r, j) => i === j ? next : r));
            }}>
            <option value="">{route ? (zh ? '路由或单价已变更，请重新选择' : 'Route or rate changed. Choose again.')
              : (zh ? '选择槽位、供应商与模型' : 'Choose a slot, provider and model')}</option>
            {routes.map(r => <option key={r.id} value={r.id} disabled={!!r.blocked || chosen.some((c, j) => i !== j && c?.id === r.id)}>
              {r.blocked && '[' + blocked[r.blocked] + '] '}{[r.slot, r.provider, r.model].join(' · ')}
            </option>)}
          </select>
          {chosen.length > 1 && <button className="icon-button" data-dispatch="remove-route" disabled={busy}
            aria-label={(zh ? '移除路由 ' : 'Remove route ') + (i + 1)}
            onClick={() => choose(chosen.filter((_, j) => j !== i))}><X size={15} /></button>}
        </div>
      ))}
    </div>
  );
}

export function BatchResults({ rows, current, history, busy, select, showQueue, api, check }: {
  rows: Receipt[]; current?: DispatchTask; history: DispatchTask[]; busy: boolean;
  api?: DispatchAPI; check?: LocalCheck;
  select: (task: DispatchTask) => void; showQueue?: EditorProps['showQueue'];
}) {
  const lang = useLang();
  const zh = lang === 'zh';
  const [compare, setCompare] = useState(false);
  return (
    <section className="dispatch-card dispatch-batch" data-dispatch="batch">
      <div className="dispatch-heading">
        <h2>{zh ? '并行派工' : 'Parallel tasks'}</h2>
        {api && <button className="text-button" data-dispatch="compare" disabled={busy}
          aria-haspopup="dialog" onClick={() => setCompare(true)}>
          <Columns3 size={14}/>{zh ? '比选结果' : 'Compare results'}
        </button>}
        {showQueue && <button className="text-button" onClick={() => showQueue()}>{zh ? '查看全部任务' : 'View all tasks'}</button>}
      </div>
      {rows.map(({ route, id, executor }) => {
        const task = current && id === current.id ? current : history.find(t => t.id === id);
        return <button type="button" key={route.id} className="dispatch-receipt" disabled={busy || !task}
          aria-pressed={!!task && task.id === current?.id} onClick={() => task && select(task)}>
          <span><strong>{route.slot}</strong><small>{executorName(task ? task.executor : executor, lang)} · {route.provider} · {route.model}</small></span>
          {task ? <Status task={task} /> : id
            ? <small>{zh ? '已提交' : 'Submitted'}</small>
            : <span className="dispatch-warning">{zh ? '结果未确认' : 'Unconfirmed'}</span>}
        </button>;
      })}
      {rows.some(row => !row.id) && <p className="dispatch-warning" role="alert">
        {zh ? '未收到部分任务的回执，可能已计费。未自动重发，请核对任务记录。'
          : 'Some receipts are missing. Charges may apply. Nothing was resent. Check task history.'}
      </p>}
      {compare && api && <CompareResults api={api} rows={rows} check={check} close={() => setCompare(false)} inspect={select}/>}
    </section>
  );
}

export function SummaryApproval({ input, confirm, cancel, invalid, checkMode }: {
  input: ModelSubmission;
  checkMode?: LocalCheck['mode'];
  invalid?: string;
  confirm: () => void;
  cancel: () => void;
}) {
  const lang = useLang();
  const zh = lang === 'zh';
  const count = input.routes.length;
  const { bytes } = checkInput(input.text);
  const costs = input.routes.map(route => referenceCost(route, bytes));
  const grouped = Array.from(new Set(input.routes.flatMap(r => r.poolId ? [r.poolId] : [])));
  return (
    <Prompt title={(zh ? '确认派工 · ' : 'Confirm dispatch · ') + taskName(input.kind, lang)} close={cancel}>
      <div className="dispatch-approval">
        <div className="dispatch-approval-body">
          <div className="dispatch-confirm-executor" data-dispatch="approved-executor">
            <strong>{zh ? '执行方式' : 'Executor'} · {executorName(input.executor, lang)}</strong>
            {input.executor === 'claude' && <p>{sessionNote(zh)}</p>}
          </div>
          <p className="dispatch-offline">
            <CircleAlert size={16} />
            {zh ? 'Mirage 将向以下外部供应商发送全文，共 ' + count + ' 次，每次都可能产生费用。请先移除敏感信息。'
              : 'Mirage will send the full text to the external provider for each route. ' + count +
                (count === 1 ? ' request. ' : ' requests in parallel. ') + 'Charges may apply to each request. Remove sensitive information first.'}
          </p>
          <p data-dispatch="attempt-bounds">{zh ? '预计耗时未知。单次执行限时 90 秒，输出上限 1,024 Token。'
            : 'Duration unknown. Limit per attempt is 90 seconds and 1,024 output tokens.'}</p>
          <div className="dispatch-targets">
            {input.routes.map((route, i) => <dl key={route.id} data-dispatch="target">
              <div><dt>{i + 1} · {zh ? '固定槽位' : 'Pinned slot'}</dt><dd>{route.slot}</dd></div>
              <div><dt>{zh ? '供应商' : 'Provider'}</dt><dd>{route.provider}</dd></div>
              {count > 1 && route.poolId && <div>
                <dt>{zh ? '供应商分组' : 'Provider group'}</dt><dd>{grouped.indexOf(route.poolId) + 1}</dd>
              </div>}
              <div><dt>{zh ? '模型' : 'Model'}</dt><dd>{route.model}</dd></div>
              <div><dt>{zh ? '输入 / 输出单价' : 'Input / output rates'}</dt>
                <dd>{route.inputPrice != null && route.outputPrice != null
                  ? route.inputPrice + ' / ' + route.outputPrice + (zh ? ' 美元 / 百万 token' : ' USD / 1M tokens')
                  : (zh ? '未知' : 'Unknown')}</dd>
              </div>
              <div><dt>{zh ? '参考成本' : 'Cost estimate'}</dt><dd>{costs[i] === undefined ? zh ? '未知' : 'Unknown'
                : '≈ $' + Number(costs[i]!.toPrecision(4))}</dd></div>
            </dl>)}
          </div>
          {costs.some(c => c !== undefined) && <small>{zh
            ? '按正文每 4 字节约 1 Token、输出 1,024 Token 估算，未计模板和缓存，以实际计费为准。'
            : 'Assumes one token per four input bytes and 1,024 output tokens. Excludes templates and caching. Actual charges may vary.'}</small>}
          {count > 1 && !!grouped.length && <small>{zh ? '同组表示共用一份供应商配置，无法据此判断实际余额。'
            : 'Routes in the same group use one provider configuration. This does not indicate an available balance.'}</small>}
          <strong>{zh ? '发送正文' : 'Text to send'} · {bytes.toLocaleString(lang)} B</strong>
          {input.kind !== 'prompt' && <small>{input.kind === 'review'
            ? zh ? '另附固定审阅指令，要求检查事实矛盾、歧义和缺漏。' : 'Also includes a fixed instruction to review inconsistencies, ambiguity and omissions.'
            : zh ? '另附固定摘要指令，要求使用原文语言简要总结。' : 'Also includes a fixed instruction to summarize in the original language.'}</small>}
          <pre tabIndex={0} data-dispatch="request-text">{input.text}</pre>
          {checkMode && <p data-dispatch="approved-check">{checkMode === 'json' ? 'JSON' : 'SHA-256'} · {zh
            ? '仅在本页核对，参考值不随正文发送。' : 'Checked on this page only. The reference is not sent.'}</p>}
          <p>{zh ? '每条路由仅尝试一次，不自动重试或切换路由。完整输入和结果保存在本机独立任务库，需逐项验收。'
            : 'One attempt per route. No automatic retry or failover. The separate local task library saves the full input and results. Review each result separately.'}</p>
        </div>
        <div className="dispatch-dialog-actions">
          {invalid && <p role="alert" className="dispatch-offline">{invalid}</p>}
          <button className="secondary-button" onClick={cancel}>{zh ? '返回编辑' : 'Back to editing'}</button>
          <button className="primary-button" data-dispatch="confirm" disabled={!!invalid} onClick={confirm}>
            <Cloud size={15} />{zh ? '确认发送 ' + count + ' 次' : count === 1 ? 'Send once' : 'Send ' + count + ' requests'}
          </button>
        </div>
      </div>
    </Prompt>
  );
}

function Status({ task }: { task: DispatchTask }) {
  const lang = useLang();
  return <span className="dispatch-state" data-state={taskState(task)}>{stateName(task, lang)}</span>;
}

export function DispatchHistory({ history, current, busy, failed, select }: {
  history?: DispatchTask[]; current?: string; busy: boolean; failed: boolean; select: (task: DispatchTask) => void;
}) {
  const lang = useLang();
  const zh = lang === 'zh';
  return (
    <aside className="dispatch-history dispatch-card" aria-labelledby="dispatch-history">
      <div className="dispatch-heading">
        <h2 id="dispatch-history"><History size={16} />{zh ? '任务历史' : 'History'}</h2>
        <small>{zh ? '最近 30 条' : 'Last 30 tasks'}</small>
      </div>
      {history?.length ? (
        <div className="dispatch-rows">
          {history.map(task => {
            const Icon = icons[task.kind] ?? SquarePen;
            return (
              <button key={task.id} aria-pressed={task.id === current} disabled={busy}
                data-task-id={task.id} onClick={() => select(task)}>
                <span className="dispatch-kind" data-task-kind={task.kind}><Icon size={16} /></span>
                <span className="dispatch-row-title">
                  <strong>{taskName(task.kind, lang)}</strong>
                  {task.kind !== 'count' && task.kind !== 'json' && <small className="dispatch-history-route">
                    {[executorName(task.executor, lang), task.slot, task.provider, task.model].filter(Boolean).join(' · ')}
                  </small>}
                  <small>{timeOf(task, lang)} · #{task.id.slice(-8)}</small>
                </span>
                <Status task={task} />
              </button>
            );
          })}
        </div>
      ) : (
        <div className="dispatch-empty">
          <Clock3 size={22} />
          <p>{failed ? (zh ? '历史暂不可用' : 'History unavailable')
            : !history ? (zh ? '正在读取…' : 'Loading…') : (zh ? '暂无任务记录' : 'No tasks yet')}</p>
        </div>
      )}
    </aside>
  );
}

export function DispatchResult({ task, busy, available, review, showQueue, check }: {
  task?: DispatchTask;
  check?: LocalCheck;
  busy?: Busy;
  available: boolean;
  showQueue?: EditorProps['showQueue'];
  review: (task: DispatchTask, accept: boolean) => void;
}) {
  const lang = useLang();
  const zh = lang === 'zh';
  const [copy, setCopy] = useState<'ok' | 'error'>();
  const loading = busy === 'get' || busy === 'run' || busy === 'review';
  const reason = task && reasonText(task, lang);
  const artifact = task?.artifact;
  const ready = !!task && !loading;
  const result = useRef<HTMLElement>(null);
  useEffect(() => {
    if (ready) result.current?.scrollIntoView({ block: 'nearest' });
  }, [ready, task?.id]);
  const copyResult = async () => {
    if (!artifact) return;
    try {
      await navigator.clipboard.writeText(artifact);
      setCopy('ok');
    } catch { setCopy('error'); }
  };
  useEffect(() => {
    if (!copy) return;
    const timer = window.setTimeout(() => setCopy(undefined), 2200);
    return () => window.clearTimeout(timer);
  }, [copy]);
  return (
    <section ref={result} className="dispatch-card dispatch-result" aria-labelledby="dispatch-result" aria-busy={loading}>
      <div className="dispatch-heading">
        <h2 id="dispatch-result">{zh ? '任务结果' : 'Result'}</h2>
        {ready && <Status task={task} />}
        {ready && artifact && <button className="text-button" data-dispatch="copy" onClick={() => void copyResult()}>
          {copy === 'ok' ? <Check size={14} /> : <Clipboard size={14} />}
          {copy === 'ok' ? (zh ? '已复制' : 'Copied') : (zh ? '复制结果' : 'Copy result')}
        </button>}
      </div>
      {copy === 'error' && <p role="alert" className="dispatch-warning">{zh ? '无法写入剪贴板。' : 'Could not copy to the clipboard.'}</p>}
      {ready ? <>
        <div className="dispatch-metadata">
          <strong>{taskName(task.kind, lang)}</strong>
          {task.kind !== 'count' && task.kind !== 'json' &&
            <span data-dispatch="result-executor">{executorName(task.executor, lang)}</span>}
          <span>{timeOf(task, lang)} · #{task.id.slice(-8)}</span>
          {task.model && <span>{[task.slot, task.provider, task.model].filter(Boolean).join(' · ')}</span>}
          {task.kind !== 'count' && task.kind !== 'json' && (task.inputTokens !== undefined || task.outputTokens !== undefined) &&
            <span>{zh ? '输入 / 输出' : 'In / out'} · {task.inputTokens ?? '—'} / {task.outputTokens ?? '—'} tokens</span>}
          {showQueue && <button className="text-button" data-dispatch="queue-detail" onClick={() => showQueue(task.id)}>
            {zh ? '查看执行记录' : 'Execution details'}
          </button>}
        </div>
        {task.input !== undefined && <details className="dispatch-original" data-dispatch="original">
          <summary>{zh ? '对照原文' : 'Compare with input'}</summary>
          <pre tabIndex={0}>{task.input}</pre>
        </details>}
        {!!task.events?.length && <details className="dispatch-original" data-dispatch="events">
          <summary>{zh ? '状态记录' : 'Activity'} · {task.events.length}</summary>
          <ol className="dispatch-events">
            {task.events.map((event, i) => <li key={i}>
              <span>{stateName({ ...task, state: event.state }, lang)}</span>
              <time>{new Date(event.at).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en')}</time>
            </li>)}
          </ol>
        </details>}
        {artifact !== undefined && <pre tabIndex={0} data-dispatch="artifact">{artifact}</pre>}
        {artifact !== undefined && check && <CheckBadge task={task} check={check}/>}
        {reason && <p className={task.reason === 'model_mismatch' ? 'dispatch-warning' : ''}>{reason}</p>}
        {['pending', 'running'].includes(task.state) && (
          <p>{zh ? '点击右上角刷新，查看最新状态。' : 'Use Refresh at the top right to check the latest status.'}</p>
        )}
        {task.state === 'uncertain' && <p className="dispatch-warning">
          {zh ? '执行结果未确认，未自动重发。模型请求可能已计费，请先核对请求记录。'
            : 'Result unconfirmed. Nothing was resent. Model requests may have been billed. Check Requests first.'}
        </p>}
        {task.state === 'review' && !canReview(task) && <p role="alert" className="dispatch-warning">
          {zh ? '缺少完整结果或校验值，无法验收。请刷新后核对。' : 'Missing result or checksum. Refresh before reviewing.'}
        </p>}
        {canReview(task) && (
          <div className="dispatch-review">
            <button data-dispatch="reject" className="secondary-button dispatch-reject" disabled={!!busy || !available}
              onClick={() => review(task, false)}><CircleX size={14} />{zh ? '驳回…' : 'Reject…'}</button>
            <button data-dispatch="accept" className="primary-button" disabled={!!busy || !available || !artifact}
              onClick={() => review(task, true)}><CheckCheck size={15} />{zh ? '通过验收' : 'Accept'}</button>
          </div>
        )}
      </> : <div className="dispatch-empty" role="status">
        {loading ? <LoaderCircle size={23} className="dispatch-spin" /> : <FileOutput size={23} />}
        <p>{busy === 'get' ? (zh ? '正在读取任务…' : 'Loading task…')
          : busy === 'review' ? (zh ? '正在保存验收决定…' : 'Saving your review…')
          : busy === 'run' ? (zh ? '任务正在运行，请稍候。' : 'Task running. Please wait.')
          : (zh ? '运行任务或选择一条历史记录查看结果。' : 'Run a task or select one from history to see its result.')}</p>
      </div>}
    </section>
  );
}
