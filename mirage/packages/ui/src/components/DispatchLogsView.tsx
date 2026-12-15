import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Inbox,
  RefreshCw,
  Sparkles,
  X,
} from 'lucide-react';
import type {
  DispatchAPI,
  DispatchFilter,
  DispatchPoolReport,
  DispatchTask,
} from '../api/client';
import { canReview, reasonText, stateName, taskName } from '../dispatch';
import { useLang } from '../i18n';
import { dateLabel, StateLabel, TaskRow, useDispatchRevision } from './TaskRows';
import { Prompt } from './Workspace';
import './dispatch-hub.css';

const PAGE_SIZE = 20;

// Reads can compete with the bounded native worker pool on slow starts. Never
// retry a mutation here, and do not launch another read for a superseded view.
async function readLog<T>(request: () => Promise<T>, live: () => boolean): Promise<T> {
  for (const delay of [0, 120, 240, 480]) {
    if (delay) await new Promise<void>(resolve => window.setTimeout(resolve, delay));
    if (!live()) break;
    try { return await request(); } catch { /* Report an error after the last attempt. */ }
  }
  throw Error('Log read unavailable');
}

export class LogReader {
  private epoch = 0;
  private receipt?: {source: string; task: DispatchTask};
  clear() { ++this.epoch; this.receipt = undefined; }
  owns(source: string, id: string | undefined, task: DispatchTask) {
    return this.receipt?.source === source && this.receipt.task === task && task.id === id;
  }
  async read(source: string, id: string, run: () => Promise<DispatchTask>, show: (row: DispatchTask) => void) {
    this.clear();
    const epoch = this.epoch;
    const task = await run();
    if (epoch !== this.epoch || task.id !== id) return;
    this.receipt = {source, task};
    show(task);
  }
}

const LOG_FILTERS: Array<[DispatchFilter, string, string]> = [
  ['all', '全部', 'All'],
  ['review', '待验收', 'In review'],
  ['active', '进行中', 'Active'],
  ['problems', '报错与异常', 'Issues'],
  ['accepted', '已通过', 'Accepted'],
];

export type DispatchLogsInitial = {
  tasks?: DispatchTask[];
  detail?: DispatchTask;
  report?: DispatchPoolReport;
  showProfiles?: boolean;
};

export type ReportStatus = 'loading' | 'ready' | 'error' | 'unavailable';
export type ReportState = { key: string; status: ReportStatus; report?: DispatchPoolReport };

export async function loadPoolReport(
  api: Pick<DispatchAPI, 'poolReport'>,
  source: 'pool' | 'desktop',
  days: 1 | 7 | 30,
): Promise<ReportState> {
  const key = `${source}:${days}`;
  if (source !== 'pool' || !api.poolReport) return { key, status: 'unavailable' };
  try {
    return { key, status: 'ready', report: await api.poolReport(days) };
  } catch {
    return { key, status: 'error' };
  }
}

function sameVisibleTask(a?: DispatchTask, b?: DispatchTask) {
  return !!a && !!b && a.id === b.id && a.state === b.state && a.artifactSha256 === b.artifactSha256;
}

export default function DispatchLogsView({
  api,
  initialFilter = 'all',
  initialTaskId,
  initial,
}: {
  api: DispatchAPI;
  initialFilter?: DispatchFilter;
  initialTaskId?: string;
  initial?: DispatchLogsInitial;
}) {
  const lang = useLang();
  const zh = lang === 'zh';
  const t = (cn: string, en: string) => (zh ? cn : en);

  const [source, setSource] = useState<'pool' | 'desktop'>(initialTaskId || !api.poolPage ? 'desktop' : 'pool');
  const [filter, setFilter] = useState<DispatchFilter>(initialFilter);
  const [offset, setOffset] = useState(0);
  const [tasks, setTasks] = useState<DispatchTask[]>(initial?.tasks ?? []);
  const [total, setTotal] = useState(initial?.tasks?.length ?? 0);
  const [selectedId, setSelectedId] = useState<string | undefined>(
    initialTaskId ?? initial?.detail?.id ?? initial?.tasks?.[0]?.id,
  );
  const [detail, setDetail] = useState<DispatchTask | undefined>(initial?.detail);
  const [loading, setLoading] = useState(!initial?.tasks);
  const [decisionPrompt, setDecisionPrompt] = useState<{ action: 'reject' | 'cancel'; task: DispatchTask }>();
  const [decisionBusy, setDecisionBusy] = useState(false);
  const [artifactCopied, setArtifactCopied] = useState(false);

  const [reportDays, setReportDays] = useState<1 | 7 | 30>(7);
  const [reportState, setReportState] = useState<ReportState>(() => {
    const key = `${source}:7`;
    if (source !== 'pool' || !api.poolReport) return { key, status: 'unavailable' };
    if (initial?.report) return { key, status: 'ready', report: initial.report };
    return { key, status: 'loading' };
  });
  const [reportRetry, setReportRetry] = useState(0);
  const [showProfiles, setShowProfiles] = useState(Boolean(initial?.showProfiles));

  const [revision, bumpRevision] = useDispatchRevision(api);

  const [reader] = useState(() => new LogReader());
  const panel = useRef<HTMLDivElement>(null);
  const anchor = useRef(initialTaskId);
  const manual = useRef(false);
  const pages = useRef(0);
  const entered = useRef(false);
  const [start, setStart] = useState(0);
  const [focus, setFocus] = useState<string>();
  const [problem, setProblem] = useState(false);
  const [pageError, setPageError] = useState(false);
  const [actionError, setActionError] = useState(false);
  const [detailPending, setDetailPending] = useState(false);
  const [detailVersion, reloadDetail] = useState(0);
  const detailSelection = useRef<string | undefined>(undefined);
  const selectedRow = tasks.find(row => row.id === selectedId);
  const selectedState = selectedRow?.state;
  const selectedDigest = selectedRow?.artifactSha256;
  const visibleDetail = detail?.id === selectedId && detail?.state === selectedState &&
    (!selectedDigest || detail?.artifactSha256 === selectedDigest) ? detail : undefined;
  function clear() {
    reader.clear(); setDetail(undefined); setDecisionPrompt(undefined); setArtifactCopied(false);
  }
  function change(next: typeof source, category: DispatchFilter, at = 0, explicitSource = false) {
    ++pages.current;
    if (explicitSource || next !== source) manual.current = true;
    anchor.current = undefined;
    clear(); setFocus(undefined); setTasks([]); setSelectedId(undefined); setProblem(false);
    setLoading(true); setDetailPending(false); setPageError(false); setActionError(false);
    setSource(next); setFilter(category); setStart(at); setOffset(at); bumpRevision();
  }

  useEffect(() => {
    const ticket = ++pages.current;
    const id = anchor.current;
    setLoading(true); setPageError(false);
    const loader = source === 'pool' ? api.poolPage : api.page;
    const live = () => ticket === pages.current;
    void (async () => {
      if (!loader) throw Error();
      const page = await readLog(() => loader(filter, start, id), live);
      if (!live()) return;
      if (!manual.current && source === 'pool' && !id && !start && !page.total) {
        const poolTotal = filter === 'all' ? 0 : (await readLog(() => loader('all', 0), live)).total;
        if (!live()) return;
        if (!poolTotal) {
          const desktop = await readLog(() => api.page('all', 0), live);
          if (!live()) return;
          if (desktop.total) {
            // The initial empty pool may choose desktop, but never override an
            // operator source change or an explicit task anchor.
            manual.current = true;
            clear(); setTasks([]); setSelectedId(undefined);
            setSource('desktop');
            return;
          }
        }
      }
      if (id && (page.offset == null || !page.items.some(row => row.id === id))) throw Error();
      if (!id && start && !page.items.length) { setStart(Math.max(0, start-PAGE_SIZE)); return; }
      setOffset(page.offset ?? start); setTasks(page.items); setTotal(page.total);
      setSelectedId(old => id ?? (page.items.some(row => row.id === old) ? old : page.items[0]?.id));
    })().catch(() => {
      if (ticket !== pages.current) return;
      clear(); setTasks([]); setTotal(0); setSelectedId(undefined); setDetailPending(false); setPageError(true);
    }).finally(() => { if (ticket === pages.current) setLoading(false); });
    return () => { ++pages.current; };
  }, [api, source, filter, start, revision]);

  useEffect(() => {
    const key = `${source}:${reportDays}`;
    if (source !== 'pool' || !api.poolReport) {
      setReportState(current => current.key === key && current.status === 'unavailable'
        ? current : { key, status: 'unavailable' });
      return;
    }
    let live = true;
    setReportState(current => current.key === key && current.status === 'ready'
      ? current : { key, status: 'loading' });
    void loadPoolReport(api, source, reportDays).then(state => { if (live) setReportState(state); });
    return () => { live = false; };
  }, [api, source, reportDays, revision, reportRetry]);

  useEffect(() => {
    const load = source === 'pool' ? api.poolGet : api.get;
    if (!selectedId || !load || !selectedState) return;
    let live = true;
    if (panel.current?.querySelector('.job-detail h3:focus')) setFocus(selectedId);
    const selection = `${source}:${selectedId}`;
    if (detailSelection.current !== selection) {
      detailSelection.current = selection;
      setDetail(undefined);
      setDecisionPrompt(undefined);
      setArtifactCopied(false);
    }
    reader.clear();
    setProblem(false); setDetailPending(true);
    void reader.read(source, selectedId, () => readLog(() => load(selectedId), () => live), setDetail)
      .catch(() => { if (live) setProblem(true); })
      .finally(() => { if (live) setDetailPending(false); });
    return () => { live = false; reader.clear(); };
  }, [api, source, selectedId, selectedState, selectedDigest, detailVersion, revision, reader]);

  useEffect(() => {
    if (!loading && focus && detail?.id === focus) {
      panel.current?.querySelector<HTMLElement>('.job-detail h3')?.focus();
      setFocus(undefined);
    }
  }, [focus, detail, loading]);

  const performTaskAction = async (action: 'accept' | 'reject' | 'cancel', task: DispatchTask) => {
    if (entered.current || !sameVisibleTask(task, visibleDetail) || !reader.owns(source, selectedId, task) ||
      !tasks.some(row => row.id === task.id && row.state === task.state)) return;
    entered.current = true; setDecisionBusy(true); setActionError(false); clear();
    try {
      if (action === 'cancel' && task.state === 'pending') {
        const cancel = source === 'pool' ? api.poolCancel : api.cancel;
        if (!cancel) throw Error();
        await cancel(task.id);
      } else if (action !== 'cancel' && canReview(task)) {
        const review = source === 'pool' ? api.poolReview : api.review;
        if (!review) throw Error();
        await review(task.id, action === 'accept', task.artifactSha256!);
      }
    } catch { setActionError(true); }
    finally {
      entered.current = false; setDecisionBusy(false);
      reloadDetail(n => n + 1); bumpRevision();
    }
  };

  const tokens = (v?: {totalTokens:number|null; knownTokens?:number|null; meteredAttempts?:number; externalAttempts?:number}) => {
    if (!v) return '—';
    const label = v.totalTokens != null ? v.totalTokens.toLocaleString() : v.knownTokens != null
      ? t('已知小计 ', 'Partial ') + v.knownTokens.toLocaleString() : t('未知','Unknown');
    return v.externalAttempts ? label + ' · ' + t('计量 ', 'Metered ') + (v.meteredAttempts ?? 0) + '/' + v.externalAttempts : label;
  };
  const currentReportKey = `${source}:${reportDays}`;
  const effectiveReport: ReportState = reportState.key === currentReportKey
    ? reportState
    : source !== 'pool' || !api.poolReport
      ? { key: currentReportKey, status: 'unavailable' }
      : { key: currentReportKey, status: 'loading' };
  const reportStatus = effectiveReport.status;
  const report = reportStatus === 'ready' ? effectiveReport.report : undefined;
  const activeRemedies = report?.remedies?.active ?? [];
  const s = report?.savings;
  const firstPassPct = s && s.tasks > 0 ? Math.round((s.firstPass / s.tasks) * 100) : null;
  const hasOptimizationDetails = Boolean(
    report?.profiles.length || report?.errors.length || activeRemedies.length,
  );

  return (
    <div className="dispatch-hub" ref={panel} data-center={loading ? 'loading' : problem || pageError || actionError ? 'error' : 'ready'} data-dispatch-logs="ready" data-log-source={source}
      onKeyDown={e => {
        if (e.key === 'Escape' && !decisionPrompt && (e.target as HTMLElement).closest('.job-detail')) {
          e.preventDefault(); e.stopPropagation();
          setFocus(undefined);
          panel.current?.querySelector<HTMLElement>('.job-row[aria-current]')?.focus();
        }
      }}>
      {(problem || pageError || actionError) && <div role="alert">
        <span>{actionError ? t('未能确认操作结果，请先核对当前状态。','Action not confirmed. Check the current state before trying again.') :
          t('未能核对任务记录。','Could not verify task records.')}</span>{' '}
        <button type="button" onClick={() => { setProblem(false); setActionError(false); clear(); reloadDetail(n => n + 1); bumpRevision(); }}>{t('刷新','Refresh')}</button>
      </div>}
      {/* Compact Top Summary & Optimization Strip */}
      <section className="dh-card dh-compact-card" data-hub-card="reports">
        {reportStatus === 'loading' && (
          <p role="status" data-report-status="loading" className="dh-sub" style={{ margin: 0 }}>
            {t('正在读取调度统计…', 'Loading dispatch report…')}
          </p>
        )}
        {reportStatus === 'error' && (
          <div role="alert" data-report-status="error">
            <span>{t('未能读取调度统计报告。', 'Could not load the dispatch report.')}</span>{' '}
            <button type="button" onClick={() => setReportRetry(n => n + 1)}>{t('重试', 'Retry')}</button>
          </div>
        )}
        <div className="dh-section-tabs">
          <div className="dh-kpi-strip">
            <div className="dh-kpi-inline">
              <small>{t('调度任务', 'Tasks')}</small>
              <strong>{s ? s.tasks.toLocaleString() : '—'}</strong>
            </div>
            <div className="dh-kpi-inline">
              <small>{t('首轮直过率', 'First pass')}</small>
              <strong>{firstPassPct !== null ? `${firstPassPct}%` : '—'}</strong>
            </div>
            <div className="dh-kpi-inline">
              <small>{t('异常与限流', 'Issues')}</small>
              <strong>{s ? (s.failed + s.unsettled + s.rateLimited).toLocaleString() : '—'}</strong>
            </div>
            <div className="dh-kpi-inline">
              <small>{t('Token 用量', 'Token usage')}</small>
              <strong>{tokens(s)}</strong>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div className="dh-seg" role="group" aria-label={t('统计周期', 'Window')}>
              {([1, 7, 30] as const).map((d) => (
                <button
                  key={d}
                  type="button"
                  aria-pressed={reportDays === d}
                  onClick={() => setReportDays(d)}
                >
                  {d === 1 ? t('今日', 'Today') : t(`近 ${d} 天`, `${d}d`)}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="secondary-button dh-tool-btn"
              data-toggle-profiles
              aria-expanded={showProfiles}
              onClick={() => setShowProfiles((v) => !v)}
            >
              <Sparkles size={14} />
              {t('优化明细', 'Optimization')}
              <ChevronDown
                size={13}
                style={{ transform: showProfiles ? 'rotate(180deg)' : undefined, transition: 'transform 0.15s' }}
              />
            </button>
          </div>
        </div>

        {showProfiles && (
          <div className="dh-opt-drawer" data-hub-opt-drawer>
            {reportStatus === 'loading' ? (
              <p role="status" className="dh-sub" style={{ margin: 0 }}>
                {t('正在读取调度统计…', 'Loading dispatch report…')}
              </p>
            ) : reportStatus === 'error' ? (
              <div role="alert">
                <span>{t('未能读取调度统计报告。', 'Could not load the dispatch report.')}</span>{' '}
                <button type="button" onClick={() => setReportRetry(n => n + 1)}>{t('重试', 'Retry')}</button>
              </div>
            ) : reportStatus === 'unavailable' ? (
              <p className="dh-sub" style={{ margin: 0 }}>
                {t(
                  '统计报告仅适用于「Agent 派工」来源。',
                  'The dispatch report covers Agent pool jobs only.',
                )}
              </p>
            ) : !hasOptimizationDetails ? (
              <p className="dh-sub" style={{ margin: 0 }}>
                {t(
                  '暂无足够样本。开始派工后，后端会自动统计各路线的首过率、耗时并给出调序与故障恢复建议。',
                  'Not enough samples yet. Once tasks run, route quality, latency and kernel remedies appear here.',
                )}
              </p>
            ) : (
              <>
                {!!report?.profiles.length && (
                  <div className="dh-table-wrap">
                    <table className="dh-table">
                      <thead>
                        <tr>
                          <th>{t('路线 / 类型', 'Route / Type')}</th>
                          <th>{t('尝试 / 通过 / 失败', 'Runs / OK / Fail')}</th>
                          <th>{t('首过率', 'First pass')}</th>
                          <th>{t('中位耗时', 'Median')}</th>
                          <th>{t('Token', 'Tokens')}</th>
                          <th>{t('自动优化建议', 'Advice')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {report.profiles.map((p, idx) => (
                          <tr key={`${p.route}-${p.capability}-${idx}`}>
                            <td>
                              <strong>{p.route}</strong> · {taskName(p.capability, lang)}
                            </td>
                            <td>
                              {p.attempts} / {p.accepted} / {p.failed}
                            </td>
                            <td>{p.firstPassRate !== null ? `${Math.round(p.firstPassRate * 100)}%` : '—'}</td>
                            <td>{p.medianMs !== null ? `${(p.medianMs / 1000).toFixed(2)}s` : '—'}</td>
                            <td>{tokens(p)}</td>
                            <td>
                              <span
                                className="dh-badge"
                                data-tone={p.priorityDelta < 0 ? 'ok' : p.priorityDelta > 0 ? 'warn' : undefined}
                              >
                                {p.priorityDelta < 0
                                  ? t('建议优先', 'Promote')
                                  : p.priorityDelta > 0
                                    ? t('建议后移', 'Demote')
                                    : t('维持原序', 'Hold')}
                              </span>{' '}
                              <span style={{ color: 'var(--muted)' }}>{p.explanation}</span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {!!activeRemedies.length && (
                  <div className="dh-errors-list" data-hub-active-remedies>
                    <strong style={{ fontSize: 12 }}>{t('生效中的自动恢复暂停', 'Active Remedy Pauses')}</strong>
                    {activeRemedies.slice(0, 4).map((raw, idx) => {
                      const item = raw && typeof raw === 'object' ? raw : {};
                      const patch = typeof item.patch_id === 'string' ? item.patch_id : '';
                      const rule = typeof item.rule === 'string' ? item.rule : t('自动恢复', 'Remedy');
                      const route = typeof item.route === 'string' ? item.route : '';
                      const pool = typeof item.pool === 'string' ? item.pool : '';
                      const until = typeof item.until === 'number' && Number.isFinite(item.until) ? item.until * 1000 : undefined;
                      return (
                        <div key={patch || idx} className="dh-error-item" data-active-remedy>
                          <header>
                            <span>
                              <strong>{rule}</strong>
                              {route ? ` · ${route}` : ''}
                              {pool ? ` · ${pool}` : ''}
                            </span>
                            {until !== undefined && (
                              <span className="dh-badge" data-tone="warn">
                                {new Date(until).toLocaleString(zh ? 'zh-CN' : 'en-GB', {
                                  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
                                })}
                              </span>
                            )}
                          </header>
                          {patch && <span className="dh-sub" style={{ margin: 0 }}><code>#{patch.slice(-8)}</code></span>}
                        </div>
                      );
                    })}
                  </div>
                )}

                {!!report?.remedies?.rules?.length && (
                  <div className="dh-errors-list" data-hub-remedies>
                    <strong style={{ fontSize: 12 }}>{t('内核自动恢复规则', 'Kernel Fault Remedies')}</strong>
                    {report.remedies.rules.slice(0, 4).map((rule, idx) => (
                      <div key={`${rule.code}-${idx}`} className="dh-error-item">
                        <header>
                          <span>
                            <strong>{rule.code}</strong> · {rule.kind}
                          </span>
                        </header>
                        <span className="dh-sub" style={{ margin: 0 }}>{rule.recovery}</span>
                      </div>
                    ))}
                  </div>
                )}

                {!!report?.errors.length && (
                  <div className="dh-errors-list">
                    <strong style={{ fontSize: 12 }}>{t('近期报错摘要', 'Recent Errors')}</strong>
                    {report.errors.slice(0, 4).map((err) => (
                      <div key={err.id} className="dh-error-item">
                        <header>
                          <span>
                            <strong>{taskName(err.kind, lang)}</strong> · <code>#{err.id.slice(-8)}</code>
                            {err.model ? ` · ${err.model}` : ''}
                          </span>
                          <span className="dh-badge" data-tone={err.state === 'failed' ? 'danger' : 'warn'}>
                            {err.reason}
                          </span>
                        </header>
                        <span className="dh-sub" style={{ margin: 0 }}>{err.hint}</span>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </section>

      {/* Main Split Task Log & Verification Workspace */}
      <section className="dh-card" data-hub-card="queue">
        <div className="dh-section-tabs">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div className="dh-seg" role="group" aria-label={t('状态筛选', 'Filter')}>
              {LOG_FILTERS.map(([id, cn, en]) => (
                <button
                  key={id}
                  type="button"
                  data-filter={id}
                  aria-pressed={filter === id}
                  onClick={() => {
                    change(source,id);
                  }}
                >
                  {zh ? cn : en}
                </button>
              ))}
            </div>
            {api.poolPage && (
              <div className="dh-seg" role="group" aria-label={t('日志来源', 'Source')}>
                <button
                  type="button"
                  data-log-source-pick="pool"
                  aria-pressed={source === 'pool'}
                  onClick={() => {
                    change('pool',filter,0,true);
                  }}
                >
                  {t('Agent 派工', 'Agent pool')}
                </button>
                <button
                  type="button"
                  data-log-source-pick="desktop"
                  aria-pressed={source === 'desktop'}
                  onClick={() => {
                    change('desktop',filter,0,true);
                  }}
                >
                  {t('本机测试', 'Local tests')}
                </button>
              </div>
            )}
          </div>
          <button type="button" className="secondary-button dh-tool-btn" onClick={() => { clear(); reloadDetail(n => n + 1); bumpRevision(); }} disabled={loading}>
            <RefreshCw size={13} />
            {t('刷新', 'Refresh')}
          </button>
        </div>

        {tasks.length === 0 && (loading || decisionBusy || pageError) ? (
          <p role="status" data-log-page={pageError ? 'error' : 'loading'}>
            {pageError ? t('任务记录暂不可用','Task records unavailable') : t('读取任务…','Loading jobs…')}
          </p>
        ) : tasks.length === 0 ? (
          <div className="job-empty" data-log-page="empty" style={{ minHeight: 180 }}>
            <Inbox size={26} />
            <strong>{t('暂无任务记录', 'No task logs yet')}</strong>
            <span className="dh-sub" style={{ margin: 0 }}>
              {t(
                '在「调度中心」复制接入提示词发给任意 Agent 后，所有派工记录、产物回执、验收与报错都会汇总在这里。',
                'Once any connected agent dispatches work, every job receipt, review decision and error appears here.',
              )}
            </span>
          </div>
        ) : (
          <div className="jobs-grid">
            <div className="job-panel job-library">
              <header>
                <h3>
                  {t('任务流', 'Jobs')} <small>{total.toLocaleString()}</small>
                </h3>
                {total > PAGE_SIZE && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                    <button
                      type="button"
                      className="icon-button"
                      disabled={offset === 0}
                      aria-label={t('上一页', 'Previous page')}
                      data-logs-prev onClick={() => change(source,filter,Math.max(0,offset-PAGE_SIZE))}
                    >
                      <ChevronLeft size={14} />
                    </button>
                    <button
                      type="button"
                      className="icon-button"
                      disabled={offset + PAGE_SIZE >= total}
                      aria-label={t('下一页', 'Next page')}
                      data-logs-next onClick={() => change(source,filter,offset+PAGE_SIZE)}
                    >
                      <ChevronRight size={14} />
                    </button>
                  </div>
                )}
              </header>
              <div className="job-scroll" style={{ maxHeight: 460 }}>
                {tasks.map((row) => (
                  <TaskRow
                    key={row.id}
                    task={row}
                    selected={row.id === selectedId}
                    open={keyboard => {
                      if (loading && row.id !== selectedId) { ++pages.current; setLoading(false); }
                      manual.current = true;
                      setActionError(false);
                      anchor.current = filter === 'all' ? row.id : undefined;
                      setFocus(keyboard ? row.id : undefined);
                      if (row.id !== selectedId) { clear(); setSelectedId(row.id); }
                    }}
                  />
                ))}
              </div>
            </div>

            {visibleDetail && detail ? (
              <article className="job-panel job-detail" data-queue-detail={detail.id}>
                <header>
                  <h3 tabIndex={-1}>{taskName(detail.kind, lang)}</h3>
                  <StateLabel task={detail} />
                </header>
                <div className="job-detail-body">
                  <div className="job-facts">
                    <span>
                      {dateLabel(detail.createdAt, lang)} · <code title={detail.id}>#{detail.id.slice(-8)}</code>
                    </span>
                    <span>
                      {[
                        detail.executor === 'claude'
                          ? 'Claude Code'
                          : detail.executor === 'codex'
                            ? 'Codex CLI'
                            : detail.executor === 'cli' ? 'CLI' : detail.model
                              ? 'API'
                              : t('本机', 'Local'),
                        detail.route,
                        detail.provider,
                        detail.model,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                    {detail.elapsedMs !== undefined && <span>{(detail.elapsedMs / 1000).toFixed(2)}s</span>}
                    {detail.model && (
                      <span>
                        {t('Token', 'Tokens')} · {detail.inputTokens ?? '—'} / {detail.outputTokens ?? '—'}
                      </span>
                    )}
                  </div>

                  {detail.recovery && (
                    <div className="dh-recovery-box" role="status">
                      <strong>
                        <AlertTriangle size={14} />
                        {t('诊断与恢复建议', 'Diagnosis & Recovery')} · {detail.recovery.category}
                      </strong>
                      <p>{detail.recovery.hint}</p>
                    </div>
                  )}

                  {!detail.recovery && reasonText(detail, lang) && (
                    <p className="job-message">{reasonText(detail, lang)}</p>
                  )}

                  {detail.input !== undefined && (
                    <section>
                      <h4>{t('任务输入', 'Input')}</h4>
                      <pre data-queue="input">{detail.input}</pre>
                    </section>
                  )}

                  {detail.artifact !== undefined && (
                    <section>
                      <h4>
                        {t('执行回执', 'Artifact')}
                        <button
                          type="button"
                          onClick={async () => {
                            try {
                              await navigator.clipboard.writeText(detail.artifact!);
                              setArtifactCopied(true);
                              window.setTimeout(() => setArtifactCopied(false), 1800);
                            } catch {
                              /* ignore */
                            }
                          }}
                        >
                          <Copy size={13} />
                          {artifactCopied ? t('已复制', 'Copied') : t('复制', 'Copy')}
                        </button>
                      </h4>
                      <pre data-queue="result">{detail.artifact}</pre>
                    </section>
                  )}

                  <div className="job-controls">
                    {detail.state === 'pending' && (
                      <button
                        type="button"
                        className="secondary-button"
                        data-queue="cancel"
                        disabled={decisionBusy}
                        onClick={() => setDecisionPrompt({ action: 'cancel', task: detail })}
                      >
                        {t('取消等待', 'Cancel')}
                      </button>
                    )}
                    {canReview(detail) && (
                      <>
                        <button
                          type="button"
                          className="secondary-button"
                          data-queue="reject"
                          disabled={decisionBusy}
                          onClick={() => setDecisionPrompt({ action: 'reject', task: detail })}
                        >
                          <X size={14} />
                          {t('驳回', 'Reject')}
                        </button>
                        <button
                          type="button"
                          className="primary-button"
                          data-queue="accept"
                          disabled={decisionBusy}
                          onClick={() => void performTaskAction('accept', detail)}
                        >
                          <Check size={14} />
                          {t('通过验收', 'Accept')}
                        </button>
                      </>
                    )}
                  </div>

                  {!!detail.events?.length && (
                    <details className="job-events">
                      <summary>
                        {t('状态流转', 'Timeline')} · {detail.events.length}
                      </summary>
                      <ol>
                        {detail.events.map((ev, i) => (
                          <li key={i}>
                            <time>
                              {new Date(ev.at).toLocaleTimeString(zh ? 'zh-CN' : 'en-GB', { hour12: false })}
                            </time>
                            <span>{stateName({ ...detail, state: ev.state }, lang)}</span>
                          </li>
                        ))}
                      </ol>
                    </details>
                  )}
                </div>
              </article>
            ) : (
              <div className="job-panel" role="status"
                data-log-detail={problem ? 'error' : detailPending || selectedId ? 'loading' : 'unselected'}>
                {problem ? t('详情暂不可用', 'Task detail unavailable')
                  : detailPending || selectedId ? t('读取任务详情…', 'Loading task detail…')
                  : t('选择左侧任务查看详情与回执', 'Select a task to inspect details')}
              </div>
            )}
          </div>
        )}
      </section>

      {decisionPrompt && sameVisibleTask(decisionPrompt.task, visibleDetail) && (
        <Prompt
          title={
            decisionPrompt.action === 'cancel'
              ? t('取消等待中的任务？', 'Cancel pending task?')
              : t('驳回这份产物？', 'Reject this artifact?')
          }
          close={() => setDecisionPrompt(undefined)}
        >
          <p>
            {taskName(decisionPrompt.task.kind, lang)} · #{decisionPrompt.task.id.slice(-8)}
          </p>
          <p>
            {decisionPrompt.action === 'cancel'
              ? t('已开始执行的任务不会被中断。', 'Already running tasks cannot be interrupted here.')
              : t('驳回会移除候选产物并保留任务记录，不自动重发。', 'Rejecting removes the artifact and preserves the record without replaying.')}
          </p>
          <div className="job-tools">
            <button type="button" className="secondary-button" onClick={() => setDecisionPrompt(undefined)}>
              {t('返回', 'Back')}
            </button>
            <button
              type="button"
              className="primary-button"
              data-queue="confirm"
              onClick={() => void performTaskAction(decisionPrompt.action, decisionPrompt.task)}
            >
              {decisionPrompt.action === 'cancel' ? t('确认取消', 'Confirm cancel') : t('确认驳回', 'Confirm reject')}
            </button>
          </div>
        </Prompt>
      )}
    </div>
  );
}
