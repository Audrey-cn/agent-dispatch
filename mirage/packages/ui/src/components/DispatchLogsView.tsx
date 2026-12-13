import { useCallback, useEffect, useState } from 'react';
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

  const [source, setSource] = useState<'pool' | 'desktop'>(initialTaskId ? 'desktop' : 'pool');
  const [hasDesktopJobs, setHasDesktopJobs] = useState(Boolean(initialTaskId));
  const [filter, setFilter] = useState<DispatchFilter>(initialFilter);
  const [offset, setOffset] = useState(0);
  const [tasks, setTasks] = useState<DispatchTask[]>(initial?.tasks ?? []);
  const [total, setTotal] = useState(initial?.tasks?.length ?? 0);
  const [selectedId, setSelectedId] = useState<string | undefined>(
    initialTaskId ?? initial?.detail?.id ?? initial?.tasks?.[0]?.id,
  );
  const [detail, setDetail] = useState<DispatchTask | undefined>(initial?.detail);
  const [loading, setLoading] = useState(false);
  const [decisionPrompt, setDecisionPrompt] = useState<{ action: 'reject' | 'cancel'; task: DispatchTask }>();
  const [decisionBusy, setDecisionBusy] = useState(false);
  const [artifactCopied, setArtifactCopied] = useState(false);

  const [reportDays, setReportDays] = useState<1 | 7 | 30>(7);
  const [report, setReport] = useState<DispatchPoolReport | undefined>(initial?.report);
  const [showProfiles, setShowProfiles] = useState(Boolean(initial?.showProfiles));

  const [revision, bumpRevision] = useDispatchRevision(api);

  // Check if any legacy/manual desktop records exist so normal users aren't shown an empty source switch.
  useEffect(() => {
    let alive = true;
    void api
      .page('all', 0)
      .then((res) => {
        if (!alive) return;
        setHasDesktopJobs(res.total > 0);
        // If pool has 0 jobs and desktop has jobs, fall back automatically on initial open.
        if (res.total > 0 && !initialTaskId && api.poolPage) {
          void api.poolPage('all', 0).then(
            (poolRes) => {
              if (alive && poolRes.total === 0) setSource('desktop');
            },
            () => {
              if (alive) setSource('desktop');
            },
          );
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [api, initialTaskId]);

  const refreshQueue = useCallback(async () => {
    setLoading(true);
    try {
      const loader = source === 'pool' && api.poolPage ? api.poolPage : api.page;
      const page = await loader(filter, offset, initialTaskId && source === 'desktop' ? initialTaskId : undefined);
      setTasks(page.items);
      setTotal(page.total);
      setSelectedId((old) => (page.items.some((r) => r.id === old) ? old : page.items[0]?.id));
    } catch {
      setTasks([]);
      setTotal(0);
    } finally {
      setLoading(false);
    }
  }, [api, filter, offset, source, initialTaskId]);

  const refreshReport = useCallback(async () => {
    if (!api.poolReport) return;
    try {
      setReport(await api.poolReport(reportDays));
    } catch {
      setReport(undefined);
    }
  }, [api, reportDays]);

  useEffect(() => {
    void refreshQueue();
  }, [refreshQueue, revision]);

  useEffect(() => {
    void refreshReport();
  }, [refreshReport, revision]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(undefined);
      return;
    }
    let alive = true;
    const loader = source === 'pool' && api.poolGet ? api.poolGet : api.get;
    void loader(selectedId).then(
      (data) => {
        if (alive) setDetail(data);
      },
      () => {
        if (alive) setDetail(undefined);
      },
    );
    return () => {
      alive = false;
    };
  }, [api, source, selectedId, revision]);

  const performTaskAction = async (action: 'accept' | 'reject' | 'cancel', task: DispatchTask) => {
    if (decisionBusy) return;
    setDecisionBusy(true);
    setDecisionPrompt(undefined);
    try {
      if (action === 'cancel') {
        const fn = source === 'pool' && api.poolCancel ? api.poolCancel : api.cancel;
        await fn(task.id);
      } else if (canReview(task)) {
        const fn = source === 'pool' && api.poolReview ? api.poolReview : api.review;
        await fn(task.id, action === 'accept', task.artifactSha256!);
      }
      bumpRevision();
    } finally {
      setDecisionBusy(false);
    }
  };

  const s = report?.savings;
  const firstPassPct = s && s.tasks > 0 ? Math.round((s.firstPass / s.tasks) * 100) : null;
  const hasOptimizationDetails = Boolean(
    report?.profiles.length || report?.errors.length || report?.remedies?.rules?.length,
  );

  return (
    <div className="dispatch-hub" data-center="ready" data-dispatch-logs="ready">
      {/* Compact Top Summary & Optimization Strip */}
      <section className="dh-card dh-compact-card" data-hub-card="reports">
        <div className="dh-section-tabs">
          <div className="dh-kpi-strip">
            <div className="dh-kpi-inline">
              <small>{t('调度任务', 'Tasks')}</small>
              <strong>{s ? s.tasks.toLocaleString() : '0'}</strong>
            </div>
            <div className="dh-kpi-inline">
              <small>{t('首轮直过率', 'First pass')}</small>
              <strong>{firstPassPct !== null ? `${firstPassPct}%` : '—'}</strong>
            </div>
            <div className="dh-kpi-inline">
              <small>{t('异常与限流', 'Issues')}</small>
              <strong>{s ? (s.failed + s.unsettled + s.rateLimited).toLocaleString() : '0'}</strong>
            </div>
            <div className="dh-kpi-inline">
              <small>{t('已测 Token', 'Measured tokens')}</small>
              <strong>{s ? s.totalTokens.toLocaleString() : '0'}</strong>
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
            {!hasOptimizationDetails ? (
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
                            <td>{p.totalTokens.toLocaleString()}</td>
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
                    setFilter(id);
                    setOffset(0);
                  }}
                >
                  {zh ? cn : en}
                </button>
              ))}
            </div>
            {hasDesktopJobs && (
              <div className="dh-seg" role="group" aria-label={t('日志来源', 'Source')}>
                <button
                  type="button"
                  aria-pressed={source === 'pool'}
                  onClick={() => {
                    setSource('pool');
                    setOffset(0);
                  }}
                >
                  {t('Agent 派工', 'Agent pool')}
                </button>
                <button
                  type="button"
                  aria-pressed={source === 'desktop'}
                  onClick={() => {
                    setSource('desktop');
                    setOffset(0);
                  }}
                >
                  {t('本机测试', 'Local tests')}
                </button>
              </div>
            )}
          </div>
          <button type="button" className="secondary-button dh-tool-btn" onClick={bumpRevision} disabled={loading}>
            <RefreshCw size={13} />
            {t('刷新', 'Refresh')}
          </button>
        </div>

        {tasks.length === 0 ? (
          <div className="job-empty" style={{ minHeight: 180 }}>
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
                      onClick={() => setOffset((o) => Math.max(0, o - PAGE_SIZE))}
                    >
                      <ChevronLeft size={14} />
                    </button>
                    <button
                      type="button"
                      className="icon-button"
                      disabled={offset + PAGE_SIZE >= total}
                      aria-label={t('下一页', 'Next page')}
                      onClick={() => setOffset((o) => o + PAGE_SIZE)}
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
                    open={() => setSelectedId(row.id)}
                  />
                ))}
              </div>
            </div>

            {detail ? (
              <article className="job-panel job-detail" data-queue-detail={detail.id}>
                <header>
                  <h3>{taskName(detail.kind, lang)}</h3>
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
                            : detail.model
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
              <div className="job-panel job-empty">
                {t('选择左侧任务查看详情与回执', 'Select a task to inspect details')}
              </div>
            )}
          </div>
        )}
      </section>

      {decisionPrompt && (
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
