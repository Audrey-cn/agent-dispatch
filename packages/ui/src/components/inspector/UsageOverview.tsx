import { useState } from 'react';
import type { RecordEntry, StatsPeriod, UsageStats } from '../../api/client';
import { fill, useI18n } from '../../i18n.js';
import { PERIODS_EN, PERIODS_ZH, compact, duration } from './constants';

export function UsageOverview({
  period,
  setPeriod,
  stats,
  records,
  model,
  limited,
}: {
  period: StatsPeriod;
  setPeriod: (period: StatsPeriod) => void;
  stats: UsageStats;
  records: RecordEntry[];
  model: string;
  limited: boolean;
}) {
  const { t, lang } = useI18n();
  const L = (zh: string, en: string) => (lang === 'zh' ? zh : en);
  const periods = lang === 'zh' ? PERIODS_ZH : PERIODS_EN;
  const [dailyCap, setDailyCap] = useState(() =>
    typeof window === 'undefined' ? 0 : Number(localStorage.getItem('dispatch-daily-token-cap') || 0),
  );
  const usage = period === 'day' && dailyCap > 0 ? Math.round((stats.totalTokens / dailyCap) * 100) : null;
  const successRate = stats.requests ? Math.round((stats.success / stats.requests) * 100) + '%' : '—';
  const ms = (value: number) => Math.round(value) + ' ' + t.inspector.ms;
  const outcomes = stats.outcomes;
  const recent = records.slice(0, 60).reverse();
  const peak = Math.max(1, ...recent.map((x) => x.totalMs));
  const topModel = Math.max(1, ...stats.models.map((m) => m.tokens));
  return (
    <section className="request-overview" aria-label={L('用量统计', 'Usage')}>
      <div className="request-toolbar">
        <div className="segmented" role="group" aria-label={L('统计周期', 'Period')}>
          {periods.map(([p, label]) => (
            <button
              key={p}
              type="button"
              className={period === p ? 'on' : ''}
              aria-pressed={period === p}
              onClick={() => setPeriod(p)}
            >
              {label}
            </button>
          ))}
        </div>
        <select
          aria-label={L('日 Token 警戒线', 'Daily token alert')}
          value={dailyCap}
          onChange={(e) => {
            setDailyCap(Number(e.target.value));
            localStorage.setItem('dispatch-daily-token-cap', e.target.value);
          }}
        >
          <option value="0">{L('每日提醒关闭', 'Daily alert off')}</option>
          {[1, 3, 5, 10].map((n) => (
            <option key={n} value={n * 1000000}>
              {L('每日提醒 ', 'Daily alert ')}
              {n}M tokens
            </option>
          ))}
        </select>
      </div>
      {limited && (
        <p role="status" className="request-hint">
          {L('累计统计暂不可用，仅统计已载入的请求。', 'Totals unavailable. Showing loaded requests only.')}
        </p>
      )}
      <div className="request-metrics">
        <div>
          <span>{L('请求总数', 'Requests')}</span>
          <strong>{stats.requests.toLocaleString()}</strong>
          <small>
            {L('HTTP 成功率 ', 'HTTP success ')}
            {successRate}
          </small>
        </div>
        <div>
          <span>{t.inspector.stats.tokens}</span>
          <strong title={String(stats.totalTokens)}>
            {compact(stats.totalTokens)}
            {usage !== null && (
              <small className={usage >= 100 ? 'error' : usage >= 80 ? 'request-warning' : ''}>
                {usage}%
              </small>
            )}
          </strong>
          <small>
            {stats.cachedTokens > 0
              ? L(
                  '命中 ' + stats.cacheHitRate + '% · 省 ' + compact(stats.cachedTokens),
                  stats.cacheHitRate + '% cached · ' + compact(stats.cachedTokens) + ' saved',
                )
              : fill(t.inspector.inOut, {
                  i: compact(stats.promptTokens),
                  o: compact(stats.completionTokens),
                })}
          </small>
          {Boolean(stats.partialUsageRequests) && (
            <small className="request-warning">
              {L(stats.partialUsageRequests + ' 条用量不完整', stats.partialUsageRequests + ' partial')}
            </small>
          )}
        </div>
        <div>
          <span>{L('平均首次输出', 'Avg first output')}</span>
          <strong title={stats.avgFirstOutputMs === undefined ? '' : ms(stats.avgFirstOutputMs)}>
            {stats.avgFirstOutputMs === undefined ? '—' : duration(stats.avgFirstOutputMs)}
          </strong>
          <small>
            {L('平均总耗时 ', 'Avg total ')}
            {stats.requests ? duration(stats.avgLatencyMs) : '—'}
          </small>
        </div>
        <div>
          <span title={L('含接续与纠正尝试', 'Includes recovery attempts')}>
            {L('守护记录', 'Guard events')}
          </span>
          <strong>{stats.totalFixes.toLocaleString()}</strong>
          <small>{fill(t.inspector.failovers, { n: stats.failovers })}</small>
        </div>
      </div>
      <div className="request-analysis">
        {outcomes && (
          <details className="disclosure">
            <summary>{L('请求结果与工具参数修复', 'Outcomes and tool argument repairs')}</summary>
            <div className="disclosure-body tabular-nums">
              <div>
                {L('首次输出样本 ', 'First output samples ')}
                {stats.firstOutputSamples ?? 0}
              </div>
              <div>
                {L('返回正文', 'Answer')} {outcomes.answer ?? 0} · {L('发出工具调用', 'Tool issued')}{' '}
                {outcomes.tool ?? 0} · {L('携带回执的请求', 'Requests with tool results')}{' '}
                {outcomes.resultRequests ?? 0} · {L('桌面新增回执', 'New desktop receipts')}{' '}
                {outcomes.receipts ?? 0} · {L('已发起续接', 'Handoff issued')} {outcomes.handoff ?? 0} ·{' '}
                {L('拦截', 'Blocked')} {outcomes.blocked ?? 0}
              </div>
              <div>
                {L('中断或未完成', 'Stalled or incomplete')}{' '}
                {(outcomes.stalled ?? 0) + (outcomes.incomplete ?? 0) + (outcomes.unconfirmed ?? 0)} ·{' '}
                {L('客户端取消', 'Client cancelled')} {outcomes.cancelled ?? 0} · {L('请求失败', 'Failed')}{' '}
                {outcomes.failed ?? 0} · {L('未跟踪', 'Untracked')} {outcomes.unknown ?? 0}
              </div>
              <div>
                {L('本地修复工具参数', 'Local argument repairs')} {outcomes.toolRepaired ?? 0} ·{' '}
                {L('缺参拦截', 'Missing arguments blocked')} {outcomes.toolRejected ?? 0}
                {!!outcomes.toolRetried && <> · {L('历史纠正请求', 'Legacy correction requests')} {outcomes.toolRetried}</>}
                {!!outcomes.correctedTool && <> · {L('历史纠正后发出调用', 'Legacy calls issued after correction')} {outcomes.correctedTool}</>}
              </div>
              {outcomes.rateLimited || outcomes.cooldownSkipped ? (
                <div>
                  {L('遇到上游限流', 'Rate limited')} {outcomes.rateLimited ?? 0} ·{' '}
                  {L('跳过冷却密钥', 'Skipped cooling keys')} {outcomes.cooldownSkipped ?? 0}
                  <small className="muted">
                    {' '}
                    {L(
                      '同一请求可能命中两项，也可能已切换成功。',
                      'Counts can overlap and include successful failovers.',
                    )}
                  </small>
                </div>
              ) : null}
              <small className="muted">
                {L(
                  '按请求统计。正文不代表任务完成，桌面回执也可能包含执行错误。平均首次输出仅包含有观测值的请求。',
                  'Per request. Answers do not establish task completion. Desktop receipts can contain errors. First output averages include observed samples only.',
                )}
              </small>
              {stats?.models
                .filter((m) => m.outcomes && (!model || model === m.model))
                .map((m) => {
                  const o = m.outcomes!;
                  const incomplete =
                    (o.stalled ?? 0) + (o.incomplete ?? 0) + (o.unconfirmed ?? 0) + (o.blocked ?? 0);
                  return (
                    <div key={m.model} style={{ overflowWrap: 'anywhere' }}>
                      <strong>{m.model}</strong> · {L('平均首次输出', 'Avg first output')}{' '}
                      {m.avgFirstOutputMs === undefined ? '—' : ms(m.avgFirstOutputMs)} (
                      {m.firstOutputSamples ?? 0}){' · '}
                      {L('正文', 'Answer')} {o.answer ?? 0} · {L('工具', 'Tool')} {o.tool ?? 0} ·{' '}
                      {L('携带回执', 'With results')} {o.resultRequests ?? 0} ·{' '}
                      {L('桌面新增回执', 'New desktop receipts')} {o.receipts ?? 0} ·{' '}
                      {L('发起接续', 'Handoff')} {o.handoff ?? 0} ·{' '}
                      {L('未完成或拦截', 'Incomplete or blocked')} {incomplete}
                      {o.rescueAttempts ? (
                        <div className="muted">
                          {L('网关续答', 'Gateway continuations')} {o.rescueAttempts} · {L('正文', 'Answer')}{' '}
                          {o.rescueAnswers ?? 0} · {L('工具', 'Tool')} {o.rescueTools ?? 0}
                          {' · '}
                          {L('未完成', 'Incomplete')} {o.rescueIncomplete ?? 0} ·{' '}
                          {L('失败或取消', 'Failed or cancelled')} {o.rescueFailed ?? 0}
                          {' · '}
                          {L('全程 ≥30 秒', 'Total ≥30s')} {o.rescueSlow ?? 0}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
            </div>
          </details>
        )}

        {(stats.models.length > 0 || recent.length > 0) && (
          <details className="disclosure request-trends">
            <summary>{L('模型用量与近期耗时', 'Model usage and latency')}</summary>
            <div className="disclosure-body">
              {stats.models.map((m) => (
                <div className="request-share" key={m.model}>
                  <span>{m.model}</span>
                  <span>
                    {L(m.requests + ' 次', m.requests + ' requests')} · {compact(m.tokens)} tokens
                  </span>
                  <div>
                    <div style={{ width: (m.tokens / topModel) * 100 + '%' }} />
                  </div>
                </div>
              ))}
              {recent.length > 0 && (
                <>
                  <span>
                    {L(
                      '最近 ' + recent.length + ' 次请求耗时',
                      'Last ' + recent.length + ' request durations',
                    )}
                  </span>
                  <svg
                    width="100%"
                    height={72}
                    viewBox={'0 0 ' + recent.length * 18 + ' 100'}
                    preserveAspectRatio="none"
                    role="img"
                    aria-label={L('近期请求耗时', 'Recent latency')}
                  >
                    {recent.map((x, i) => {
                      const h = Math.max(4, (x.totalMs / peak) * 100);
                      return (
                        <rect
                          key={x.id}
                          x={i * 18}
                          y={100 - h}
                          width={14}
                          height={h}
                          rx={2}
                          fill={x.statusCode < 400 ? 'var(--accent)' : 'var(--danger)'}
                        >
                          <title>{[x.slotId, x.targetModel, ms(x.totalMs)].join(' · ')}</title>
                        </rect>
                      );
                    })}
                  </svg>
                </>
              )}
            </div>
          </details>
        )}
      </div>
    </section>
  );
}
