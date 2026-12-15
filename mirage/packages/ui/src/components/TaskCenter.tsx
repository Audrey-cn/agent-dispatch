import { useEffect, useRef, useState } from 'react';
import { ChartNoAxesCombined, Check, ChevronLeft, ChevronRight, Copy, FilePlus2, Inbox, Plus, RefreshCw, X } from 'lucide-react';
import type { DispatchAPI, DispatchFilter, DispatchKind, DispatchTask } from '../api/client';
import { canReview, reasonText, stateName, taskName } from '../dispatch';
import { useLang } from '../i18n';
import { dateLabel, StateLabel, TaskRow, useDispatchRevision } from './TaskRows';
import { Prompt } from './Workspace';

const filters = [
  ['all', '全部', 'All'], ['active', '执行中', 'Active'], ['review','待验收','In review'],
  ['accepted', '已通过', 'Accepted'], ['problems', '异常与取消', 'Issues & cancelled'],
] as const;
const size = 20;
type Compose = (kind?: DispatchKind, text?: string) => void;
type Action = 'accept' | 'reject' | 'cancel';
type Paged = Awaited<ReturnType<DispatchAPI['page']>>;
type Decision = { action: Action; task: DispatchTask };

export function JobDetail({ task, compose, disabled, decide }: {
  task: DispatchTask; compose: Compose; disabled: boolean; decide: (decision: Decision) => void;
}) {
  const lang = useLang();
  const zh = lang === 'zh';
  const t = (a: string, b: string) => zh ? a : b;
  const [copy, setCopy] = useState<'ok' | 'error'>();
  const local = task.kind === 'count' || task.kind === 'json';
  const uncertain = task.state === 'uncertain';
  const review = canReview(task);
  const reason = reasonText(task,lang);
  const token = (n?: number) => n === undefined ? '—' : n.toLocaleString();
  const run = (action: Action) => decide({action,task});
  return <article data-queue-detail={task.id} className="job-panel job-detail">
    <header><h3 tabIndex={-1}>{taskName(task.kind,lang)}</h3><StateLabel task={task}/></header>
    <div className="job-detail-body">
      <div className="job-facts">
        <span>{dateLabel(task.createdAt,lang)} · <code title={task.id}>#{task.id.slice(-8)}</code></span>
        <span>{local ? t('本机工具','On device') : [task.executor === 'claude' ? 'Claude Code' : task.executor === 'codex' ? 'Codex CLI' : task.executor === 'cli' ? 'CLI' : 'API',task.slot,task.provider,task.model].filter(Boolean).join(' · ')}</span>
        {!local && <span>{t('输入 / 输出','In / out')} · {token(task.inputTokens)} / {token(task.outputTokens)} tokens</span>}
      </div>
      {uncertain && <p className="job-caution" role="status">{t(
        '未能确认上游结果，可能已扣费。请先核实供应商记录，系统不会自动重发。',
        'The provider may have charged for this request. Check its records first. No automatic retry.')}</p>}
      {reason && !review && !uncertain && <p className="job-message">{reason}</p>}
      {task.input !== undefined && <section>
        <h4>{t('原始输入','Original input')}</h4>
        <pre tabIndex={0} data-queue="input">{task.input}</pre>
      </section>}
      {task.artifact !== undefined && <section>
        <h4>{t('执行结果','Result')}
          <button type="button" data-queue="copy" onClick={async () => {
            try { await navigator.clipboard.writeText(task.artifact!); setCopy('ok'); }
            catch { setCopy('error'); }
          }}><Copy size={13}/>{copy === 'ok' ? t('已复制','Copied') : t('复制','Copy')}</button>
        </h4>
        {copy === 'error' && <p role="alert">{t('复制失败，请手动选择文本。','Copy failed. Select the text manually.')}</p>}
        <pre tabIndex={0} data-queue="result">{task.artifact}</pre>
      </section>}
      {review && <p className="job-message">{reason || t('请对照原文验收。','Check the output against your input.')}</p>}
      {task.state === 'pending' && <p className="job-message">{t(
        '任务尚未执行。取消后可复制到新任务，重新确认提交。','This task has not started. After cancelling you can open a new draft.')}</p>}
      <div className="job-controls">
        {task.input !== undefined && !uncertain && ['accepted','failed','cancelled','rejected','review'].includes(task.state) &&
          <button type="button" disabled={disabled} data-queue="draft" onClick={() => compose((['count','json','summarize','prompt','review'].includes(task.kind) ? task.kind : 'prompt') as DispatchKind,task.input)}>
            <FilePlus2 size={14}/>{t('复制为新任务','New draft')}</button>}
        {task.state === 'pending' && <button type="button" className="secondary-button" data-queue="cancel"
          disabled={disabled} onClick={() => run('cancel')}>{t('取消等待','Cancel pending task')}</button>}
        {review && <>
          <button type="button" className="secondary-button" data-queue="reject"
            disabled={disabled} onClick={() => run('reject')}><X size={14}/>{t('驳回…','Reject…')}</button>
          <button type="button" className="primary-button" data-queue="accept"
            disabled={disabled} onClick={() => run('accept')}><Check size={14}/>{t('通过验收','Accept')}</button>
        </>}
      </div>
      {!!task.events?.length && <details className="job-events">
        <summary>{t('状态记录','Activity')} · {task.events.length}</summary>
        <ol>{task.events.map(({state,at},i) => <li key={i}>
          <time>{new Date(at).toLocaleTimeString(zh ? 'zh-CN' : 'en-GB', {hour12:false})}</time>
          <span>{stateName({...task,state,reason:state === task.state ? task.reason : undefined},lang)}</span>
        </li>)}</ol>
      </details>}
    </div>
  </article>;
}

export default function TaskCenter({ api, filter: initial, taskId, compose, showStats }: {
  api: DispatchAPI; filter: DispatchFilter; taskId?: string; compose: Compose; showStats: () => void;
}) {
  const zh = useLang() === 'zh';
  const t = (a: string,b: string) => zh ? a : b;
  const [filter,setFilter] = useState(initial);
  const [start,setStart] = useState(0);
  // Keep a direct link pinned across refreshes, even if new jobs push it onto another page.
  const anchor = useRef(taskId);
  const center = useRef<HTMLDivElement>(null);
  const [focusDetail,setFocusDetail] = useState<string>();
  const [page,setPage] = useState<Paged>();
  const offset = page?.offset ?? start;
  const [selected,select] = useState<string>();
  const [detail,setDetail] = useState<DispatchTask>();
  const [busy,setBusy] = useState(false);
  const entered = useRef(false);
  const [prompt,setPrompt] = useState<Decision>();
  const [problem,setProblem] = useState<'list'|'detail'|'decision'|'missing'>();
  const [revision, refresh] = useDispatchRevision(api);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let current = true;
    setLoading(true);
    const id = anchor.current;
    void api.page(filter, start, id).then(result => {
      if (!current) return;
      if (id && (result.offset == null || !result.items.some(row => row.id === id))) {
        setPage(undefined);
        select(undefined);
        setProblem('missing');
        return;
      }
      if (!id && start && !result.items.length) {
        setStart(Math.max(0, start - size));
        return;
      }
      setPage(result);
      setProblem(old => old === 'list' || old === 'missing' ? undefined : old);
      select(old => id ?? (result.items.some(row => row.id === old) ? old : result.items[0]?.id));
    }, () => {
      if (!current) return;
      setProblem('list');
      setPage(undefined);
      select(undefined);
    }).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [api,filter,start,revision]);
  useEffect(() => {
    let current = true;
    if (!selected) { setDetail(undefined); return; }
    void api.get(selected).then(data => {
      if (!current) return;
      if (data.id !== selected) { setDetail(undefined); setProblem('detail'); return; }
      setDetail(data);
      setProblem(old => old === 'detail' ? undefined : old);
    }, () => {
      if (!current) return;
      setDetail(undefined);
      setProblem('detail');
    });
    return () => { current = false; };
  }, [api,selected,revision]);
  const change = (next: DispatchFilter, start: number) => {
    if (filter === next && offset === start && !anchor.current && !problem) return;
    anchor.current = undefined;
    setFocusDetail(undefined);
    setLoading(true); setPage(undefined); select(undefined); setDetail(undefined);
    setProblem(undefined); setFilter(next); setStart(start); refresh();
  };
  const perform = async ({task, action}: Decision) => {
    if (entered.current) return;
    entered.current = true;
    setPrompt(undefined); setBusy(true); setProblem(undefined);
    try {
      if (action === 'cancel') await api.cancel(task.id);
      else if (canReview(task)) await api.review(task.id, action === 'accept',task.artifactSha256!);
      else throw Error();
    } catch { setProblem('decision'); }
    finally {
      setDetail(undefined); refresh(); entered.current = false; setBusy(false);
    }
  };
  const decide = (decision: Decision) => {
    if (decision.action === 'accept') void perform(decision);
    else setPrompt(decision);
  };
  const total = page?.total ?? 0;
  const empty = !loading && page && total === 0;
  const active = detail && detail.id === selected && page?.items.some(row => row.id === selected) ? detail : undefined;
  const currentRow = () => center.current?.querySelector<HTMLButtonElement>('.job-row[aria-current]');
  useEffect(() => {
    if (selected && !loading) currentRow()?.scrollIntoView({block:'nearest'});
  }, [selected,offset,loading]);
  useEffect(() => {
    if (focusDetail && active?.id === focusDetail) {
      center.current?.querySelector<HTMLElement>('.job-detail h3')?.focus();
      setFocusDetail(undefined);
    }
  }, [focusDetail,active]);
  return <div ref={center} className="task-center" data-center={loading ? 'loading' : 'ready'}
    onKeyDown={event => {
      if (event.key === 'Escape' && !prompt && (event.target as HTMLElement).closest('.job-detail')) {
        event.preventDefault();
        currentRow()?.focus();
      }
    }}>
    <div className="job-top">
      <div className="job-tabs" role="group" aria-label={t('任务状态','Task status')}>
        {filters.map(([id,cn,en]) => <button key={id} type="button" data-filter={id} aria-pressed={filter === id}
          disabled={busy} onClick={() => change(id,0)}>{zh ? cn : en}</button>)}
      </div>
      <div className="job-tools">
        <button type="button" onClick={refresh} aria-label={t('刷新','Refresh')} disabled={loading || busy}><RefreshCw size={15}/></button>
        <button type="button" onClick={showStats} data-queue="stats"><ChartNoAxesCombined size={15}/>{t('用量','Usage')}</button>
        <button type="button" className="primary-button" onClick={() => compose()}><Plus size={15}/>{t('新建任务','New task')}</button>
      </div>
    </div>
    {problem === 'missing' ? <div role="alert" className="job-notice">
      {t('未找到指定的任务，未选择其他记录。','Task not found. No other record was selected.')}
      <button type="button" onClick={() => change('all',0)}>{t('查看全部','View all')}</button>
    </div> : problem && <div role="alert" className="job-notice">
      {problem === 'decision' ? t('状态或内容可能已变化。请重新核对任务。','This task may have changed. Check the latest receipt.') :
        t('无法加载任务，请刷新后重试。','Unable to load tasks. Refresh to try again.')}
      <button type="button" onClick={() => { setProblem(undefined); refresh(); }}>{t('刷新','Refresh')}</button>
    </div>}
    {empty ? <section className="job-panel job-empty"><Inbox size={26}/>
      <strong>{filter === 'all' ? t('还没有任务','No tasks yet') : t('当前没有此状态的任务','No tasks with this status')}</strong>
      <button type="button" onClick={() => filter === 'all' ? compose() : change('all',0)}>
        {filter === 'all' ? t('新建任务','New task') : t('查看全部','View all')}
      </button>
    </section> : <div className="jobs-grid">
      <section className="job-panel job-library" aria-busy={loading}>
        <header><h3>{t('任务列表','Tasks')} {page && <small>{total.toLocaleString()}</small>}</h3>
          {total > size && <nav aria-label={t('任务分页','Pagination')}>
            <button aria-label={t('上一页','Previous')} disabled={!offset || busy} onClick={() => change(filter,offset-size)}><ChevronLeft size={15}/></button>
            {offset/size+1} / {Math.ceil(total/size)}
            <button aria-label={t('下一页','Next')} disabled={offset+size >= total || busy} onClick={() => change(filter,offset+size)}><ChevronRight size={15}/></button>
          </nav>}
        </header>
        <div className="job-scroll" key={filter+offset}>
          {page?.items.map(task => <TaskRow key={task.id} task={task} selected={task.id === selected}
            open={keyboard => {
              if (busy || loading) return;
              // A manual selection supersedes the incoming link. Filtered lists advance on review.
              anchor.current = filter === 'all' ? task.id : undefined;
              setFocusDetail(keyboard ? task.id : undefined);
              setProblem(undefined);
              select(task.id);
              if (task.id === selected) refresh();
            }}/>)}
        </div>
      </section>
      {active ? <JobDetail key={active.id} task={active} disabled={busy || loading} decide={decide} compose={compose}/> :
        <div role="status" className="job-empty">{(selected || loading) && !problem && t('正在读取…','Loading…')}</div>}
    </div>}
    {prompt && <Prompt title={prompt.action === 'cancel' ? t('取消等待中的任务？','Cancel this pending task?') :
      t('驳回这份结果？','Reject this result?')} close={() => setPrompt(undefined)}>
      <p>{taskName(prompt.task.kind,zh ? 'zh' : 'en')} · #{prompt.task.id.slice(-8)}</p>
      <p>{prompt.action === 'cancel' ? t('已开始的任务不会被中断。','Tasks already running cannot be cancelled here.') :
        t('驳回会移除这份结果，保留任务记录。系统不会自动重发。','Rejecting removes this output but keeps the task record. There is no automatic retry.')}</p>
      <div className="job-tools">
        <button className="secondary-button" onClick={() => setPrompt(undefined)}>{t('返回','Back')}</button>
        <button className="primary-button" data-queue="confirm" onClick={() => void perform(prompt)}>
          {prompt.action === 'cancel' ? t('确认取消','Cancel task') : t('驳回并移除结果','Reject and remove')}
        </button>
      </div>
    </Prompt>}
  </div>;
}
