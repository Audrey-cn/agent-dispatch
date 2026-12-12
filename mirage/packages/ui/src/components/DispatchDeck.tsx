import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlignLeft, ChartNoAxesCombined, Braces, Check, CheckCheck, CircleAlert, CircleX, Clipboard, Clock3, Cloud,
  FileOutput, History, LoaderCircle, Monitor, Play, RefreshCw, Sparkles,
} from 'lucide-react';
import type { DispatchAPI, DispatchKind, DispatchRoute, DispatchTask } from '../api/client';
import {
  checkInput, pinnedRoute, reasonText, runOnce, stateName, taskName, taskState, textLimit,
  type Runtime, type Submission,
} from '../dispatch';
import { useLang, type Lang } from '../i18n';
import { Prompt } from './Workspace';
import './dispatch.css';

const kinds = ['count', 'json', 'summarize'] as const;
const icons = { count: AlignLeft, json: Braces, summarize: Sparkles };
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

  const execute = async (command: Submission | Review) => {
    if (locked.current) return;
    const reviewing = 'task' in command;
    if (reviewing && (command.task !== detail || detail.state !== 'review')) return;
    locked.current = true;
    const id = ++revision.current;
    const current = () => id === revision.current;
    setFailure(undefined);
    setBusy(reviewing ? 'review' : 'run');
    setDetail(undefined);
    try {
      const task = reviewing
        ? await api.review(command.task.id, command.accept)
        : await runOnce(api, command, current);
      if (!current()) return;
      if (task) setDetail(task);
      else setFailure('route');
    } catch {
      if (current()) setFailure(reviewing ? 'review' : command.kind === 'summarize' ? 'summary' : 'run');
    } finally {
      locked.current = false;
      if (current()) {
        setBusy(undefined);
        // Reconcile with the library, including after a lost receipt. Never resubmit.
        void refresh(undefined, true);
      }
    }
  };

  return { runtime, history, detail, busy, failure, select, execute, refresh: () => refresh(detail?.id) };
}

export default function DispatchDeck({ api, showStats }: { api?: DispatchAPI; showStats?: () => void }) {
  const zh = useLang() === 'zh';
  if (!api || ![api.status, api.list, api.get, api.run, api.review].every(method => typeof method === 'function')) return (
    <div className="dispatch-offline" role="status">
      <CircleAlert size={17} />
      {zh ? '此窗口没有任务调度服务。请使用支持任务调度的 Mirage 桌面版。'
        : 'Dispatch is unavailable in this window. Open a supported version of Mirage desktop.'}
    </div>
  );
  return <DispatchWorkspace api={api} showStats={showStats} />;
}

function DispatchWorkspace({ api, showStats }: { api: DispatchAPI; showStats?: () => void }) {
  const lang = useLang();
  const zh = lang === 'zh';
  const { runtime, history, detail, busy, failure, select, execute, refresh } = useDispatch(api);
  const [kind, setKind] = useState<DispatchKind>('count');
  // Keep local input separate so switching tools never stages private data for an upstream.
  const [drafts, setDrafts] = useState({ count: '', json: '', summarize: '' });
  const [chosen, choose] = useState<DispatchRoute>();
  const [approval, setApproval] = useState<Extract<Submission, { kind: 'summarize' }>>();
  const [reject, setReject] = useState<DispatchTask>();
  const text = drafts[kind];
  const { bytes, issue } = checkInput(text);
  const external = kind === 'summarize';
  const routes = runtime?.routes ?? [];
  const route = pinnedRoute(routes, chosen);
  const canRun = !busy && runtime?.available && !issue && (!external || !!route);
  const messages: Record<Failure, string> = {
    read: zh ? '无法读取任务记录。请刷新后重试。' : 'Could not load task records. Refresh to retry.',
    run: zh ? '未能确认执行结果，请先检查任务历史。' : 'Could not confirm the result. Check task history first.',
    summary: zh ? '未能确认摘要结果。请求可能已计费，重新提交前请检查历史。'
      : 'Summary result unconfirmed. The request may have been billed. Check history before submitting again.',
    review: zh ? '未能确认验收状态。请重新打开这条任务核对。' : 'Could not confirm the review. Reopen the task to check its status.',
    route: zh ? '固定路由已变更或不可用，未发送文本。请重新选择并确认。'
      : 'The pinned route changed or is unavailable. Nothing was sent. Choose a route and confirm again.',
  };
  const placeholders = {
    count: zh ? '粘贴多行文本，跳过空行和只有空白字符的行。' : 'Paste text to count lines that contain more than whitespace.',
    json: zh ? '粘贴单个 JSON 值，按键名排序并压缩。请勿使用重复键。' : 'Paste a single JSON value to sort keys and compact it. Avoid duplicate keys.',
    summarize: zh ? '粘贴需要总结的文本。发送前请移除敏感信息。' : 'Paste text to summarize. Remove sensitive information before sending.',
  };
  const submit = () => {
    if (!canRun) return;
    if (kind === 'summarize') {
      if (route) setApproval({ kind, text, route: { ...route } });
    } else void execute({ kind, text });
  };
  return (
    <div className="dispatch-deck">
      <div className="dispatch-toolbar">
        <div className="route-tabs" role="group" aria-label={zh ? '任务类型' : 'Task type'}>
          {kinds.map((value) => {
            const Icon = icons[value];
            return <button key={value} data-dispatch-kind={value} aria-pressed={value === kind}
              disabled={busy === 'run'} onClick={() => setKind(value)}>
              <Icon size={15} />{taskName(value, lang)}
            </button>;
          })}
        </div>
        <div className="dispatch-runtime">
          {showStats && <button type="button" className="text-button" data-dispatch="stats" disabled={!!busy} onClick={showStats}>
            <ChartNoAxesCombined size={15} /> {zh ? '用量与统计' : 'Usage & stats'}
          </button>}
          <i className={'signal' + (runtime?.available ? '' : ' inactive')} />
          <span>Agent Dispatch{runtime?.version && ' · ' + runtime.version}</span>
          <button className="icon-button" data-dispatch="refresh" disabled={!!busy}
            aria-label={zh ? '刷新服务和历史' : 'Refresh service and history'} onClick={() => void refresh()}>
            <RefreshCw size={15} className={busy === 'refresh' ? 'dispatch-spin' : ''} />
          </button>
        </div>
      </div>
      {runtime && !runtime.available && (
        <div role="alert" className="dispatch-offline">
          <CircleAlert size={16} />
          {zh ? '本机调度服务不可用。请刷新，或重新启动 Mirage 桌面版。'
            : 'Local dispatch is unavailable. Refresh or restart Mirage desktop.'}
        </div>
      )}
      <div className="dispatch-grid">
        <div className="dispatch-work">
          <section className="dispatch-card dispatch-compose" aria-labelledby="dispatch-input-label">
            <div className="dispatch-heading">
              <h2 id="dispatch-input-label">{zh ? '任务输入' : 'Task input'}</h2>
              <span className="dispatch-method" data-external={external}>
                {external ? <Cloud size={14} /> : <Monitor size={14} />}
                {external ? (zh ? '通过 Mirage 调用模型' : 'Model via Mirage') : (zh ? '仅本机运行' : 'Local only')}
              </span>
            </div>
            {external && (
              <label className="dispatch-route">
                {zh ? '固定路由' : 'Pinned route'}
                <select data-dispatch="route" value={route?.id ?? ''}
                  disabled={!routes.length || busy === 'run'} onChange={(event) => choose(routes.find(r => r.id === event.target.value))}>
                  <option value="">{zh ? '选择槽位、供应商与模型' : 'Choose a slot, provider and model'}</option>
                  {routes.map(r => <option key={r.id} value={r.id}>{[r.slot, r.provider, r.model].join(' · ')}</option>)}
                </select>
              </label>
            )}
            {external && runtime?.available && !routes.length && (
              <p className="dispatch-warning" role="status">
                {zh ? '没有可用的固定路由。请检查本机网关和模型路由，或使用本地工具。'
                  : 'No pinned route available. Check the gateway and model routes, or use a local tool.'}
              </p>
            )}
            <div className="dispatch-editor">
              <textarea aria-labelledby="dispatch-input-label" aria-describedby="dispatch-storage dispatch-input-status"
                key={kind} data-dispatch="input" placeholder={placeholders[kind]} value={text}
                spellCheck={false} autoCorrect="off" autoCapitalize="off" autoComplete="off"
                readOnly={busy === 'run'} onChange={e => setDrafts({ ...drafts, [kind]: e.target.value })} />
              <div id="dispatch-input-status" className="dispatch-editor-tools">
                <span className={issue && bytes > 0 ? 'dispatch-warning' : ''}>
                  {bytes.toLocaleString(lang)} / {textLimit.toLocaleString(lang)} B
                  {issue === 'size' && (zh ? ' · 超出上限' : ' · Over limit')}
                  {issue === 'invalid' && (zh ? ' · 含无效字符' : ' · Invalid character')}
                  {issue === 'empty' && bytes > 0 && (zh ? ' · 仅含空白' : ' · Whitespace only')}
                </span>
                <button className="text-button" disabled={!text || busy === 'run'}
                  onClick={() => setDrafts({ ...drafts, [kind]: '' })}>
                  {zh ? '清空输入' : 'Clear input'}
                </button>
              </div>
            </div>
            <div className="dispatch-actions">
              <p id="dispatch-storage">
                {zh ? '运行后，完整输入和结果保存在本机独立任务库。'
                  : 'Full inputs and results are saved in a separate task library on this device.'}
                {external && <strong>{zh ? '文本将发给外部供应商，可能产生费用。'
                  : 'Text is sent to the provider and may incur charges.'}</strong>}
              </p>
              <button className="primary-button" data-dispatch="run" disabled={!canRun}
                aria-haspopup={external ? 'dialog' : undefined} onClick={submit}>
                {busy === 'run' ? <LoaderCircle className="dispatch-spin" size={15} /> : <Play size={14} />}
                {busy === 'run' ? (zh ? '运行中' : 'Running') : external ? (zh ? '检查并发送…' : 'Review request…') : (zh ? '本机运行' : 'Run locally')}
              </button>
            </div>
          </section>
          {failure && <p role="alert" className="dispatch-offline"><CircleAlert size={15} />{messages[failure]}</p>}
          <DispatchResult key={detail?.id} task={detail} busy={busy} available={!!runtime?.available}
            review={(task, accept) => accept ? void execute({ task, accept }) : setReject(task)} />
        </div>
        <DispatchHistory history={history} current={detail?.id} busy={!!busy} failed={failure === 'read'} select={select} />
      </div>
      {approval && <SummaryApproval input={approval} cancel={() => setApproval(undefined)} confirm={() => {
        setApproval(undefined);
        void execute(approval);
      }} />}
      {reject && <Prompt title={zh ? '驳回这份结果？' : 'Reject this result?'} close={() => setReject(undefined)}>
        <p>{zh ? '驳回后将移除这份摘要，保留任务记录。此操作无法撤销。'
          : 'Rejecting removes the summary and keeps the task record. This cannot be undone.'}</p>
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

export function SummaryApproval({ input, confirm, cancel }: {
  input: Extract<Submission, { kind: 'summarize' }>;
  confirm: () => void;
  cancel: () => void;
}) {
  const zh = useLang() === 'zh';
  return (
    <Prompt title={zh ? '发送文本生成摘要？' : 'Send text for summarization?'} close={cancel}>
      <div className="dispatch-approval">
        <p className="dispatch-offline">
          <CircleAlert size={16} />
          {zh ? '以下全文将通过 Mirage 发给外部供应商，可能产生费用。请先移除敏感信息。'
            : 'Mirage will send the full text below to an external provider. Charges may apply. Remove sensitive information first.'}
        </p>
        <dl>
          <div><dt>{zh ? '固定槽位' : 'Pinned slot'}</dt><dd>{input.route.slot}</dd></div>
          <div><dt>{zh ? '供应商' : 'Provider'}</dt><dd>{input.route.provider}</dd></div>
          <div><dt>{zh ? '模型' : 'Model'}</dt><dd>{input.route.model}</dd></div>
        </dl>
        <pre tabIndex={0} data-dispatch="request-text">{input.text}</pre>
        <p>{zh ? '仅尝试一次，不自动重试或切换路由。完整输入和结果会保存在本机独立任务库，摘要需人工验收。'
          : 'One attempt on this route. No automatic retry or failover. The separate local task library saves the full input and result. Summaries need review.'}</p>
        <div className="dispatch-dialog-actions">
          <button className="secondary-button" onClick={cancel}>{zh ? '返回编辑' : 'Back to editing'}</button>
          <button className="primary-button" data-dispatch="confirm" onClick={confirm}>
            <Cloud size={15} />{zh ? '确认发送一次' : 'Send once'}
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
            const Icon = icons[task.kind];
            return (
              <button key={task.id} aria-pressed={task.id === current} disabled={busy}
                data-task-id={task.id} onClick={() => select(task)}>
                <span className="dispatch-kind" data-task-kind={task.kind}><Icon size={16} /></span>
                <span className="dispatch-row-title">
                  <strong>{taskName(task.kind, lang)}</strong>
                  <small>{timeOf(task, lang)} · {task.id.slice(-6)}</small>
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

export function DispatchResult({ task, busy, available, review }: {
  task?: DispatchTask;
  busy?: Busy;
  available: boolean;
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
          <span>{timeOf(task, lang)} · {task.id.slice(-6)}</span>
          {task.model && <span>{task.model}</span>}
          {task.kind === 'summarize' && (task.inputTokens !== undefined || task.outputTokens !== undefined) &&
            <span>{zh ? '输入 / 输出' : 'In / out'} · {task.inputTokens ?? '—'} / {task.outputTokens ?? '—'} tokens</span>}
        </div>
        {artifact !== undefined && <pre tabIndex={0} data-dispatch="artifact">{artifact}</pre>}
        {reason && <p className={task.reason === 'model_mismatch' ? 'dispatch-warning' : ''}>{reason}</p>}
        {['pending', 'running'].includes(task.state) && (
          <p>{zh ? '点击右上角刷新，查看最新状态。' : 'Use Refresh at the top right to check the latest status.'}</p>
        )}
        {task.state === 'uncertain' && <p className="dispatch-warning">
          {zh ? '执行结果未确认，未自动重发。模型请求可能已计费，请先核对请求记录。'
            : 'Result unconfirmed. Nothing was resent. Model requests may have been billed. Check Requests first.'}
        </p>}
        {task.state === 'review' && (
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
