import { continuationReason, continuationSummary } from '../feedback';
import { useEffect, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  ChevronRight,
  CircleAlert,
  CircleX,
  Copy,
  FolderCog,
  ListX,
  Radio,
  Trash2,
  X,
} from 'lucide-react';
import type { MirageAdminClient, RecordEntry, RedactedErrorLogEntry, StatsPeriod, UsageStats } from '../api/client';
import { DispatchOverview } from './DispatchOverview';
import { HistoryBrowser } from './HistoryBrowser';
import { BillingDetails, UsageBudgetPanel } from './UsageBudgetPanel';
import { fill, protocolLabel, useI18n } from '../i18n.js';
import { Prompt } from './Workspace';
const compact = (n: number): string =>
  n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${+(n / 1000).toFixed(1)}K` : String(n);
// 用大白话说明每条静默修复规则干了什么（未收录的规则直接显示原名）
const FIX_TEXT_ZH: Record<string, string> = {
  schema_int64_coerced: '修复工具参数整数格式',
  schema_cleanup: '清洗非标工具定义',
  max_tokens_clamped: '已调低最大输出长度',
  history_images_pruned: '已移除较早的历史图片',
  thinking_effort_mapped: '自动映射思考强度',
  synergy_routed: '协同分流至辅助模型',
  vision_relayed: '已将图片转为文字交给主模型',
  stream_options_downgraded: '自动降级流式参数重试',
  think_tag_extracted: '拆分内联思考标签',
  tool_json_salvaged: '挽救残缺工具参数',
  google_bearer_stripped: '已移除 Google 请求中多余的 Bearer 凭据',
  failover_triggered: '故障自动切换备用节点',
  rate_limited: '上游限流',
  rate_limit_skipped: '跳过冷却中的密钥',
  transient_retry: '已在临时故障后重试',
  circuit_breaker_skipped: '熔断跳过异常节点',
  key_rotated: '同厂商多 Key 池自动轮转',
  context_overflow_failover: '上下文超限，已切换到备援模型',
  context_overflow_compacted: '上下文超限，已压缩历史记录并重试',
  response_control_filtered: '过滤内部控制标签',
  tool_arguments_missing: '拦截缺少必填参数的调用',
  tool_arguments_retry: '请求模型纠正工具参数',
  desktop_handoff: '已交还 Desktop 接续',
  continuation_stopped: '已停止接续',
  thinking_runaway_rescued: '已请求模型接续回答',
  prompt_cache_injected: '已添加提示词缓存断点',
  prompt_cache_downgraded: '缓存断点被拒时自动降级重试',
  role_normalized: '修复多轮对话角色顺序',
  tool_id_mapped: '对齐工具调用 ID',
  tool_config_mapped: '精准映射工具调用约束 (toolConfig)',
  structured_output_mapped: '映射结构化 JSON 输出约束 (responseSchema)',
  url_context_fetched: '自动拉取网页正文注入上下文 (urlContext)',
  history_tool_output_folded: '已折叠过长的工具输出，保留开头和结尾',
  fast_tier_routed: '轻量后台任务已转到快速通道',
  subagent_routed: '已为子代理选择指定模型',
  tool_arg_coerced: '自动纠偏工具参数类型（如字符串 JSON 转对象）',
};
const FIX_TEXT_EN: Record<string, string> = {
  schema_int64_coerced: 'Coerced int64 schema fields',
  schema_cleanup: 'Cleaned non-standard tool schema',
  max_tokens_clamped: 'Clamped max output tokens',
  history_images_pruned: 'Pruned earlier history images',
  thinking_effort_mapped: 'Mapped thinking effort level',
  synergy_routed: 'Routed to auxiliary synergy role',
  vision_relayed: 'Sent image descriptions to the primary model',
  stream_options_downgraded: 'Downgraded stream_options & retried',
  think_tag_extracted: 'Extracted inline <think> tags',
  tool_json_salvaged: 'Salvaged malformed tool JSON',
  google_bearer_stripped: 'Stripped Bearer header for Google',
  failover_triggered: 'Failed over to backup node',
  rate_limited: 'Upstream rate limit',
  rate_limit_skipped: 'Skipped cooling key',
  transient_retry: 'Silently retried transient error',
  circuit_breaker_skipped: 'Skipped open-circuit upstream',
  key_rotated: 'Rotated to next healthy key in pool',
  context_overflow_failover: 'Escalated on context overflow (400)',
  context_overflow_compacted: 'Emergency-compacted history on context overflow & retried',
  response_control_filtered: 'Internal control markup filtered',
  tool_arguments_missing: 'Incomplete tool call blocked',
  tool_arguments_retry: 'Requested corrected arguments',
  desktop_handoff: 'Handed back to Desktop',
  continuation_stopped: 'Continuation stopped',
  thinking_runaway_rescued: 'Continuation requested',
  prompt_cache_injected: 'Injected Prompt Caching breakpoints',
  prompt_cache_downgraded: 'Auto-downgraded cache_control on 400',
  role_normalized: 'Normalized turn role sequence',
  tool_id_mapped: 'Aligned tool call IDs',
  tool_config_mapped: 'Mapped toolConfig tool_choice constraint',
  structured_output_mapped: 'Mapped structured JSON output schema',
  url_context_fetched: 'Fetched webpage content for urlContext',
  history_tool_output_folded: 'Folded oversized historical tool output (head+tail kept)',
  fast_tier_routed: 'Routed lightweight background task to Fast Tier',
  subagent_routed: 'Routed the subagent to its assigned model',
  tool_arg_coerced: 'Coerced tool arguments to match declared schema',
};
const PERIODS_ZH: [StatsPeriod, string][] = [
  ['day', '今日'],
  ['week', '近 7 天'],
  ['month', '近 30 天'],
  ['year', '近 365 天'],
];
const PERIODS_EN: [StatsPeriod, string][] = [
  ['day', 'Today'],
  ['week', '7 Days'],
  ['month', '30 Days'],
  ['year', '365 Days'],
];
// 前 6 列各对应一类规则（第 6 列聚合故障转移/瞬时重试/熔断跳过）；末列收纳鉴权净化及其余未列出规则
const MAIN: string[][] = [
  ['synergy_routed', 'vision_relayed', 'subagent_routed', 'fast_tier_routed'],
  ['schema_int64_coerced'],
  ['schema_cleanup', 'tool_arg_coerced'],
  ['max_tokens_clamped', 'history_images_pruned', 'history_tool_output_folded'],
  ['thinking_effort_mapped', 'thinking_runaway_rescued', 'desktop_handoff', 'continuation_stopped'],
  [
    'failover_triggered',
    'rate_limited',
    'rate_limit_skipped',
    'transient_retry',
    'circuit_breaker_skipped',
    'key_rotated',
    'context_overflow_failover',
    'context_overflow_compacted',
  ],
];
const ALL_MAIN = new Set(MAIN.flat());
const COLUMNS_ZH = ['协同编排', '整数修复', '定义清洗', '长度钳位', '思考映射', '防断流', '鉴权净化'];
const COLUMNS_EN = ['Synergy', 'Int64 Fix', 'Schema', 'Clamp', 'Thinking', 'Anti-Drop', 'Auth/Other'];
const guarded = (x: RecordEntry, i: number): number =>
  x.sanitizations.reduce((n, s) => {
    const hit = i < MAIN.length ? MAIN[i]!.includes(s.rule) : !ALL_MAIN.has(s.rule);
    return n + (hit ? s.count || 1 : 0);
  }, 0);
function diagnoseRecord(
  r: RecordEntry | RedactedErrorLogEntry,
  lang: 'zh' | 'en',
): { title: string; advice: string; tone: 'error' | 'amber' } | null {
  const L = (zh: string, en: string) => (lang === 'zh' ? zh : en);
  const code = r.statusCode;
  const msg = (r.errorMessage || '').toLowerCase();
  if (code === 401 || code === 403)
    return {
      tone: 'error',
      title: L('鉴权失败（API Key 无效或无权限）', 'Authentication failed (invalid or unauthorized key)'),
      advice: L(
        '请前往「供应商 → 编辑」核对密钥是否过期，或检查多 Key 池标红告警。',
        'Open Providers → Edit to verify or replace the API key.',
      ),
    };
  if (code === 402 && r.billing?.at(-1)?.skipped)
    return {
      tone: 'amber',
      title: L('用量策略已阻止调用', 'Usage policy blocked the request'),
      advice: L('请在调用明细中查看跳过原因和恢复条件。', 'See the call breakdown for the reason and recovery steps.'),
    };
  if (code === 402)
    return {
      tone: 'error',
      title: L('上游账户余额或套餐额度已耗尽', 'Upstream balance or plan quota exhausted'),
      advice: L(
        '请充值、切换其他供应商，或在槽位中配置备援目标实现无感故障转移。',
        'Top up quota or add a failover backup target in Model Slots.',
      ),
    };
  if (code === 429) {
    const skipped = r.sanitizations.at(-1)?.rule === 'rate_limit_skipped';
    const wait = r.retryAfterSeconds;
    const delay = wait ? L(`当时建议等待 ${wait} 秒。`, `The suggested wait was ${wait}s. `) : '';
    return {
      tone: 'amber',
      title: skipped
        ? L('线路冷却中（429）', 'Route cooling down (429)')
        : L('上游触发限流（429）', 'Upstream rate limit (429)'),
      advice:
        delay +
        (r.hasToolResult
          ? L(
              '请保留已有回执。重试前核对工具是否已执行，避免重复操作。',
              'Keep the existing tool result. Check for completed actions before retrying.',
            )
          : L(
              '请稍后重试，或选择有独立额度的备用线路。',
              'Retry later or use a backup with independent capacity.',
            )),
    };
  }
  if (
    code === 413 ||
    /context[_ ](?:length[_ ]exceeded|window[_ ]exceeded|overflow)|maximum context length|exceeds? (?:the )?(?:maximum )?context|too many (?:input )?tokens|prompt is too long/i.test(
      msg,
    )
  )
    return {
      tone: 'amber',
      title: L('上下文超出上游模型窗口上限', 'Request exceeded upstream context window'),
      advice: L(
        '请缩短历史对话、移除旧图片，或在槽位添加上下文窗口更大的备援模型。',
        'Shorten the conversation, remove earlier images, or add a backup with a larger context window.',
      ),
    };
  if (code === 400)
    return {
      tone: 'error',
      title: L('上游拒绝请求参数（HTTP 400）', 'Upstream rejected request parameters (HTTP 400)'),
      advice: L(
        '常见于模型 ID 不存在、不支持图片或参数冲突。可复制脱敏诊断包排查。',
        'Usually an invalid model ID, unsupported image input, or parameter conflict. Copy the diagnostic for details.',
      ),
    };
  if (code === 499)
    return {
      tone: 'amber',
      title: L('客户端主动取消了请求', 'Client cancelled the request'),
      advice: L(
        '可能是你在 IDE 中停止了生成，或客户端等待超时。',
        'The client aborted generation or timed out waiting.',
      ),
    };
  if (code >= 500)
    return {
      tone: 'error',
      title: L(`上游服务异常（HTTP ${code}）`, `Upstream server error (HTTP ${code})`),
      advice: L(
        '请测试供应商连接，检查上游服务、网络或代理。',
        'Test the provider connection and check the upstream service, network and proxy.',
      ),
    };
  if (code >= 400)
    return {
      tone: 'error',
      title: L('请求失败', 'Request failed'),
      advice: r.errorMessage ? '' : L('请核对模型和上游地址。', 'Check the model and provider endpoint.'),
    };
  if (
    'continuity' in r &&
    r.continuity &&
    (r.continuity.interruptions || ['blocked', 'incomplete'].includes(r.continuity.state))
  ) {
    const task = r.continuity;
    const status =
      task.state === 'handoff'
        ? L('等待 Desktop 接续', 'Waiting for Desktop')
        : task.state === 'tool'
          ? L('已发送工具调用，等待回执', 'Tool sent, awaiting result')
          : task.state === 'answer'
            ? L('已返回正文，任务结果待核验', 'Reply returned, outcome unverified')
            : continuationReason(task.state, lang);
    const counts = L(
      `中断 ${task.interruptions} · 接续 ${task.resumed} · 回执 ${task.receipts} · 拦截重复 ${task.blocked}`,
      `Interruptions ${task.interruptions} · Resumed ${task.resumed} · Results ${task.receipts} · Replays blocked ${task.blocked}`,
    );
    const usage = `${task.tokens} tokens${task.usageComplete ? '' : L('（用量不完整）', ' (partial)')}`;
    return { tone: 'amber', title: status, advice: [task.id, counts, usage].join(' · ') };
  }
  const continuation = r.sanitizations.find(
    (a) => a.rule === 'thinking_runaway_rescued' || a.rule === 'continuation_stopped',
  );
  if (continuation)
    return {
      tone: 'amber',
      title: continuationReason(continuation.continuation?.trigger ?? continuation.detail, lang),
      advice: continuation.continuation
        ? continuationSummary(continuation.continuation, lang)
        : L(
            '已请求模型继续回答或调用工具。可在「扩展能力」调整思考上限，接续可能产生额外费用。',
            'Requested an answer or tool call. Adjust limits in Capabilities. Continuations may incur extra charges.',
          ),
    };
  if (r.sanitizations.some((a) => a.rule === 'tool_arguments_missing'))
    return {
      tone: 'amber',
      title: L('已拦截缺少必填参数的工具调用', 'Incomplete tool call blocked'),
      advice: L(
        '请核对执行结果。其他有效调用可能已执行，无需重复整批操作。',
        'Check the results before retrying. Other valid calls may already have run.',
      ),
    };
  if (r.sanitizations.some((a) => a.rule === 'context_overflow_compacted'))
    return {
      tone: 'amber',
      title: L(
        '上下文超限，已压缩历史记录并重试',
        'Context limit reached. History compacted and request retried.',
      ),
      advice: L(
        '已压缩历史思考与超长工具日志。若频繁触发，可配置更大窗口的备援模型。',
        'Earlier reasoning and long tool logs were shortened. For repeated overflows, add a backup with a larger context window.',
      ),
    };
  if (r.sanitizations.some((a) => a.rule === 'failover_triggered' || a.rule === 'context_overflow_failover'))
    return {
      tone: 'amber',
      title: L('已切换至备援节点', 'Switched to a backup provider'),
      advice: L('请检查主节点的连接和可用额度。', 'Check the primary connection and remaining quota.'),
    };
  return null;
}

interface InspectorProps {
  client?: MirageAdminClient;
  inspectId?: string;
  onInspected?: () => void;
  records: RecordEntry[];
  clear: (resetStats?: boolean) => void;
  streaming: boolean;
  fetchStats: (period: StatsPeriod) => Promise<UsageStats>;
  fetchErrorLogs?: () => Promise<RedactedErrorLogEntry[]>;
  clearErrorLogs?: () => Promise<void>;
}

function guardCount(r: RecordEntry) {
  return r.sanitizations.reduce((n, event) => n + (event.count || 1), 0);
}

function observedStats(records: RecordEntry[], period: StatsPeriod): UsageStats {
  const cutoff = new Date();
  cutoff.setHours(0, 0, 0, 0);
  cutoff.setDate(cutoff.getDate() - { day: 0, week: 6, month: 29, year: 364 }[period]);
  const rows = records.filter((r) => Date.parse(r.timestamp) >= cutoff.getTime());
  const models = new Map<string, UsageStats['models'][number]>();
  let promptTokens = 0,
    completionTokens = 0,
    totalTokens = 0,
    cachedTokens = 0;
  let totalMs = 0,
    firstOutputSamples = 0,
    firstOutputMs = 0,
    success = 0,
    failovers = 0,
    totalFixes = 0,
    partialUsageRequests = 0;
  for (const r of rows) {
    const ok = r.statusCode >= 200 && r.statusCode < 400;
    if (ok) success++;
    totalMs += r.totalMs;
    failovers += r.failoverAttempts.length;
    totalFixes += guardCount(r);
    if (
      r.sanitizations.some(
        (a) => a.continuation?.usageComplete === false || a.rule === 'tool_arguments_retry',
      )
    )
      partialUsageRequests++;
    if (r.firstOutputMs !== undefined) {
      firstOutputSamples++;
      firstOutputMs += r.firstOutputMs;
    }
    promptTokens += r.usage?.promptTokenCount ?? 0;
    cachedTokens += r.usage?.cachedContentTokenCount ?? 0;
    completionTokens += r.usage?.candidatesTokenCount ?? 0;
    totalTokens += r.usage?.totalTokenCount ?? 0;
    const model = r.targetModel || r.slotId;
    const entry = models.get(model) ?? { model, requests: 0, tokens: 0, errors: 0, avgLatencyMs: 0 };
    entry.requests++;
    entry.tokens += r.usage?.totalTokenCount ?? 0;
    entry.avgLatencyMs += (r.totalMs - entry.avgLatencyMs) / entry.requests;
    if (!ok) entry.errors++;
    models.set(model, entry);
  }
  return {
    period,
    requests: rows.length,
    success,
    errors: rows.length - success,
    failovers,
    totalTokens,
    promptTokens,
    completionTokens,
    cachedTokens,
    totalFixes,
    partialUsageRequests,
    cacheHitRate: promptTokens ? Math.min(100, Math.round((cachedTokens / promptTokens) * 100)) : 0,
    firstOutputSamples,
    avgFirstOutputMs: firstOutputSamples ? firstOutputMs / firstOutputSamples : undefined,
    avgLatencyMs: rows.length ? totalMs / rows.length : 0,
    models: [...models.values()].sort((a, b) => b.requests - a.requests),
    daily: [],
    fixes: {},
  };
}

function duration(n: number) {
  return n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 1 : 2) + ' s' : Math.round(n) + ' ms';
}

function UsageOverview({
  period,
  setPeriod,
  stats,
  records,
  model,
  limited,
  gatewayReady,
}: {
  period: StatsPeriod;
  setPeriod: (period: StatsPeriod) => void;
  stats: UsageStats;
  records: RecordEntry[];
  model: string;
  limited: boolean;
  gatewayReady: boolean;
}) {
  const { t, lang } = useI18n();
  const L = (zh: string, en: string) => (lang === 'zh' ? zh : en);
  const periods = lang === 'zh' ? PERIODS_ZH : PERIODS_EN;
  const [dailyCap, setDailyCap] = useState(() =>
    typeof window === 'undefined' ? 0 : Number(localStorage.getItem('mirage-daily-token-cap') || 0),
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
            localStorage.setItem('mirage-daily-token-cap', e.target.value);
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
      <DispatchOverview period={period} stats={stats} limited={!gatewayReady} />
      <div className="request-analysis">
        {outcomes && (
          <details className="disclosure">
            <summary>{L('请求结果与工具纠正', 'Outcomes and tool corrections')}</summary>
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
                {L('缺参拦截', 'Missing arguments')} {outcomes.toolRejected ?? 0} ·{' '}
                {L('请求纠正', 'Correction requested')} {outcomes.toolRetried ?? 0} ·{' '}
                {L('纠正后发出调用', 'Tool issued after correction')} {outcomes.correctedTool ?? 0}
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

function requestResult(r: RecordEntry, lang: 'zh' | 'en') {
  const L = (zh: string, en: string) => (lang === 'zh' ? zh : en);
  const state = r.continuity?.state ?? r.responseState;
  if (r.statusCode === 499) return { tone: 'warning', label: L('客户端取消', 'Cancelled') };
  if (r.statusCode >= 400 || r.statusCode < 200)
    return { tone: 'error', label: diagnoseRecord(r, lang)?.title ?? L('请求失败', 'Request failed') };
  if (state === 'handoff') return { tone: 'warning', label: L('等待接续', 'Handoff') };
  if (state && ['incomplete', 'blocked', 'stalled', 'unconfirmed'].includes(state))
    return { tone: 'warning', label: continuationReason(state, lang) };
  if (state === 'tool') return { tone: 'ok', label: L('工具调用', 'Tool sent') };
  if (state === 'answer') return { tone: 'ok', label: L('返回正文', 'Answer') };
  return { tone: 'ok', label: L('成功 · 结果未跟踪', 'OK · Untracked') };
}

function RequestRow({
  record: r,
  selected,
  open,
}: {
  record: RecordEntry;
  selected: boolean;
  open: () => void;
}) {
  const { lang, t } = useI18n();
  const locale = lang === 'zh' ? 'zh-CN' : 'en-US';
  const date = new Date(r.timestamp);
  const result = requestResult(r, lang);
  const Icon = result.tone === 'ok' ? CheckCircle2 : result.tone === 'error' ? CircleX : CircleAlert;
  const guards = guardCount(r);
  return (
    <button
      type="button"
      className="feed-row request-columns"
      aria-haspopup="dialog"
      aria-current={selected ? 'true' : undefined}
      onClick={open}
    >
      <time dateTime={r.timestamp} title={date.toLocaleString(locale)}>
        {date.toLocaleTimeString(locale, { hour12: false })}
        {date.toDateString() !== new Date().toDateString() && (
          <small>{date.toLocaleDateString(locale, { month: 'short', day: 'numeric' })}</small>
        )}
      </time>
      <span className="request-model">
        <strong title={r.targetModel}>{r.targetModel || r.slotId}</strong>
        <small title={r.upstreamName + ' · ' + r.slotId}>
          {r.source === 'dispatch' && 'Dispatch · '}{r.upstreamName} · {r.slotId}
        </small>
      </span>
      <span className={'request-result request-' + result.tone}>
        <span>
          <Icon size={14} />
          HTTP {r.statusCode}
        </span>
        <small title={result.label}>{result.label}</small>
      </span>
      <span className="request-tokens" title={r.usage?.totalTokenCount.toLocaleString()}>
        {r.usage ? compact(r.usage.totalTokenCount) : '—'}
        {guards > 0 && <small>{lang === 'zh' ? guards + ' 项守护' : guards + ' guarded'}</small>}
      </span>
      <span className="request-duration" title={Math.round(r.totalMs) + ' ' + t.inspector.ms}>
        {duration(r.totalMs)}
      </span>
      <ChevronRight size={16} aria-label={t.inspector.detail} />
    </button>
  );
}

function RequestDetails({ record: r, close }: { record: RecordEntry; close: () => void }) {
  const { t, lang } = useI18n();
  const L = (zh: string, en: string) => (lang === 'zh' ? zh : en);
  const dialog = useRef<HTMLDialogElement>(null);
  const [copied, setCopied] = useState<'copied' | 'failed' | ''>('');
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  useEffect(() => {
    if (!copied) return;
    const timeout = window.setTimeout(() => setCopied(''), 2000);
    return () => clearTimeout(timeout);
  }, [copied]);
  const copyDiagnostic = async (rec: RecordEntry) => {
    const bundle = {
      mirageDiagnosticVersion: 1,
      exportedAt: new Date().toISOString(),
      redacted: true,
      request: {
        id: rec.id,
        timestamp: rec.timestamp,
        slotId: rec.slotId,
        upstreamName: rec.upstreamName,
        protocol: rec.protocol,
        targetModel: rec.targetModel,
        isStream: rec.isStream,
        statusCode: rec.statusCode,
        retryAfterSeconds: rec.retryAfterSeconds,
        firstOutputMs: rec.firstOutputMs,
        thinkingMs: rec.thinkingMs,
        maxIdleMs: rec.maxIdleMs,
        continuity: rec.continuity,
        responseState: rec.responseState,
        hasToolResult: rec.hasToolResult,
        ttfbMs: rec.ttfbMs !== undefined ? Math.round(rec.ttfbMs) : undefined,
        totalMs: Math.round(rec.totalMs),
        hasImages: rec.hasImages,
        imageCount: rec.imageCount,
        toolCount: rec.toolCount,
        usage: 'usage' in rec ? rec.usage : undefined,
        billing: rec.billing,
        errorMessage: rec.errorMessage,
        failoverAttempts: rec.failoverAttempts,
        sanitizations: rec.sanitizations,
        inboundSummary: 'inboundSummary' in rec ? rec.inboundSummary : undefined,
      },
    };
    try {
      await navigator.clipboard.writeText(JSON.stringify(bundle, null, 2));
      setCopied('copied');
    } catch {
      setCopied('failed');
    }
  };
  const result = requestResult(r, lang);
  const diagnosis = diagnoseRecord(r, lang);
  const columns = lang === 'zh' ? COLUMNS_ZH : COLUMNS_EN;
  const fixText = (rule: string) => (lang === 'zh' ? FIX_TEXT_ZH : FIX_TEXT_EN)[rule] ?? rule;
  const ruleName = (rule: string) => (t.inspector.rules as Record<string, string>)[rule] ?? fixText(rule);
  const ms = (n?: number) => (n === undefined ? '—' : Math.round(n) + ' ' + t.inspector.ms);
  return (
    <dialog
      ref={dialog}
      className="request-dialog"
      aria-labelledby="request-detail-title"
      onCancel={close}
      onClick={(e) => {
        if (e.target === dialog.current) close();
      }}
    >
      <header className="modal-header">
        <h3 id="request-detail-title">{t.inspector.detail}</h3>
        <button type="button" className="secondary-button" onClick={() => void copyDiagnostic(r)}>
          {copied === 'copied' ? <Check size={14} /> : <Copy size={14} />}{' '}
          {copied === 'copied'
            ? L('已复制脱敏诊断包', 'Diagnostic copied')
            : L('复制脱敏诊断包', 'Copy diagnostic')}
        </button>
        <button
          className="icon-button"
          title={t.inspector.close}
          aria-label={t.inspector.close}
          onClick={close}
        >
          <X size={17} />
        </button>
      </header>
      <div className="modal-body">
        {copied === 'failed' && (
          <p role="alert" className="error">
            {L('复制失败，请检查剪贴板权限。', 'Copy failed. Check clipboard permissions.')}
          </p>
        )}
        <div>
          <div className="request-identity">
            <strong>{r.targetModel || r.slotId}</strong>
            <span className={'request-' + result.tone}>
              HTTP {r.statusCode} · {result.label}
            </span>
          </div>
          <p>
            {r.upstreamName} · {protocolLabel(t, r.protocol)} · {r.slotId} ·{' '}
            {new Date(r.timestamp).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US', { hour12: false })}
          </p>
          {r.clientName && (
            <p>
              {L('客户端', 'Client')} · {r.clientName}
              {r.clientKeyId && ' · …' + r.clientKeyId.slice(-6)}
            </p>
          )}
          <small>{r.id}</small>
        </div>
        {(diagnosis || r.errorMessage) && (
          <div className="request-diagnosis" data-tone={diagnosis?.tone}>
            {diagnosis && (
              <>
                <strong>{diagnosis.title}</strong>
                <p>{diagnosis.advice}</p>
              </>
            )}
            {r.errorMessage && <p className="request-message">{r.errorMessage}</p>}
          </div>
        )}
        <dl className="request-times">
          <div>
            <dt>{L('总耗时', 'Duration')}</dt>
            <dd>{ms(r.totalMs)}</dd>
          </div>
          <div>
            <dt>{L('首字节', 'First byte')}</dt>
            <dd>{ms(r.ttfbMs)}</dd>
          </div>
          <div>
            <dt>{L('首次有效输出', 'First output')}</dt>
            <dd>{ms(r.firstOutputMs)}</dd>
          </div>
          {r.isStream && (
            <>
              <div>
                <dt>{L('前置思考', 'Initial thinking')}</dt>
                <dd>{ms(r.thinkingMs)}</dd>
              </div>
              <div>
                <dt>{L('最长帧间停顿', 'Max stream gap')}</dt>
                <dd>{ms(r.maxIdleMs)}</dd>
              </div>
            </>
          )}
        </dl>
        {!!r.billing?.length && <BillingDetails calls={r.billing} />}
        {r.usage && (
          <p>
            {r.usage.totalTokenCount.toLocaleString()} tokens ·{' '}
            {fill(t.inspector.inOut, { i: r.usage.promptTokenCount, o: r.usage.candidatesTokenCount })}
            {r.usage.thoughtsTokenCount ? ' · ' + L('思考 ', 'Reasoning ') + r.usage.thoughtsTokenCount : ''}
          </p>
        )}
        {r.hasToolResult && <p>{L('本次请求携带工具回执', 'This request includes a tool result')}</p>}
        <dl className="request-guards">
          {columns.map((name, i) => (
            <div key={name} title={fixText(MAIN[i]?.[0] ?? 'google_bearer_stripped')}>
              <dt>{name}</dt>
              <dd>{guarded(r, i) || '—'}</dd>
            </div>
          ))}
        </dl>
        <div>
          <h4>{t.inspector.sanitizerReport}</h4>
          {r.sanitizations.length ? (
            r.sanitizations.map((a, i) => (
              <div className="detail-item" key={i}>
                <span className="audit">
                  {ruleName(a.rule)}
                  {a.count ? ` ×${a.count}` : ''}
                </span>
                <p>
                  {a.continuation
                    ? continuationReason(a.continuation.trigger, lang) +
                      ' · ' +
                      a.continuation.chars +
                      L(' 字', ' chars')
                    : a.detail}
                </p>
              </div>
            ))
          ) : (
            <p className="muted">{t.inspector.noSanitizations}</p>
          )}
        </div>
        <div>
          <h4>{t.inspector.inbound}</h4>
          <p>
            {fill(t.inspector.images, { n: r.imageCount })} · {fill(t.inspector.tools, { n: r.toolCount })}
          </p>
          <pre>
            {JSON.stringify(
              'inboundSummary' in r && r.inboundSummary
                ? r.inboundSummary
                : {
                    statusCode: r.statusCode,
                    hasImages: r.hasImages,
                    imageCount: r.imageCount,
                    toolCount: r.toolCount,
                  },
              null,
              2,
            )}
          </pre>
        </div>
        <div>
          <h4>{t.inspector.failover}</h4>
          {r.failoverAttempts.length ? (
            r.failoverAttempts.map((a, i) => (
              <p key={i}>
                {a.upstreamId} / {a.model} · {a.statusCode || '—'}
                <br />
                {a.error}
              </p>
            ))
          ) : (
            <p className="muted">{t.inspector.noFailover}</p>
          )}
        </div>
      </div>
    </dialog>
  );
}

type RecordAction = 'live' | 'errors' | 'reset';

export function RecordManager({
  step,
  history,
  canClear,
  choose,
  confirm,
  close,
}: {
  step: 'choose' | RecordAction;
  history: boolean;
  canClear: boolean;
  choose: (action: RecordAction) => void;
  confirm: (action: RecordAction) => void;
  close: () => void;
}) {
  const { lang } = useI18n();
  const L = (zh: string, en: string) => (lang === 'zh' ? zh : en);
  if (step === 'choose') {
    return (
      <Prompt title={L('管理记录', 'Manage records')} close={close}>
        <div className="record-choices">
          <button type="button" disabled={!canClear} onClick={() => choose(history ? 'errors' : 'live')}>
            <ListX size={18} />
            <span>
              <strong>
                {history
                  ? L('清空异常日志…', 'Clear error log…')
                  : L('清空实时请求…', 'Clear live requests…')}
              </strong>
              <small>
                {history
                  ? L('仅删除异常日志，保留实时请求和统计。', 'Keep the live feed and statistics.')
                  : L(
                      '移除全部实时请求，保留累计统计。',
                      'Remove all live requests and keep cumulative statistics.',
                    )}
              </small>
            </span>
            <ChevronRight size={15} />
          </button>
          {!history && (
            <button type="button" className="record-reset" onClick={() => choose('reset')}>
              <Trash2 size={18} />
              <span>
                <strong>{L('清空请求并重置统计…', 'Clear and reset statistics…')}</strong>
                <small>
                  {L(
                    '清空全部实时请求和网关累计数据，保留调度任务。',
                    'Clear all live requests and gateway statistics. Keep Dispatch tasks.',
                  )}
                </small>
              </span>
              <ChevronRight size={15} />
            </button>
          )}
        </div>
      </Prompt>
    );
  }
  const messages = {
    live: {
      title: L('清空实时请求？', 'Clear live requests?'),
      detail: L(
        '将清空全部实时请求，包括筛选范围之外的记录。保留累计统计和异常日志。',
        'This clears all live requests, including those hidden by filters. Statistics and the error log will be kept.',
      ),
    },
    errors: {
      title: L('清空异常日志？', 'Clear error log?'),
      detail: L(
        '将永久删除全部异常日志，包括筛选范围之外的记录。保留实时请求和统计。',
        'This permanently deletes all error log entries, including those hidden by filters. Live requests and statistics will be kept.',
      ),
    },
    reset: {
      title: L('清空请求并重置统计？', 'Clear requests and reset statistics?'),
      detail: L(
        '将删除全部实时请求和所有时间段的累计数据，包括今日预算已用金额。保留调度任务、异常日志、单价与预算设置。此操作无法撤销。',
        'All live requests and statistics for every reporting period, including today’s spend, will be deleted. Dispatch tasks, error logs, prices and budget settings will be kept. This cannot be undone.',
      ),
    },
  };
  return (
    <Prompt title={messages[step].title} close={close}>
      <p>{messages[step].detail}</p>
      <button type="button" className="secondary-button" autoFocus onClick={close}>
        {L('取消', 'Cancel')}
      </button>
      <button
        type="button"
        className="primary-button discard"
        disabled={(step === 'errors') !== history || (step !== 'reset' && !canClear)}
        onClick={() => confirm(step)}
      >
        {step === 'reset' ? L('清空并重置', 'Clear and reset') : L('确认清空', 'Clear')}
      </button>
    </Prompt>
  );
}

export default function LiveInspector({
  client,
  inspectId,
  onInspected,
  records,
  clear,
  streaming,
  fetchStats,
  fetchErrorLogs,
  clearErrorLogs,
}: InspectorProps) {
  const { t, lang } = useI18n();
  const L = (zh: string, en: string) => (lang === 'zh' ? zh : en);
  const [period, setPeriod] = useState<StatsPeriod>('day');
  const [stats, setStats] = useState<UsageStats | null>();
  const [model, setModel] = useState('');
  const [status, setStatus] = useState('');
  const [history, setHistory] = useState(false);
  const [errorHistory, setErrorHistory] = useState<RedactedErrorLogEntry[]>([]);
  const [logStatus, setLogStatus] = useState<'loading' | 'failed' | 'ready' | 'clearFailed'>('loading');
  const [selected, setSelected] = useState('');
  const [detail, setDetail] = useState<RecordEntry>();
  const [missing, setMissing] = useState(false);
  const [retry, setRetry] = useState(0);
  const [resetVersion, setResetVersion] = useState(0);
  const [management, setManagement] = useState<'choose' | RecordAction | null>(null);
  const [clearingLogs, setClearingLogs] = useState(false);
  const manageButton = useRef<HTMLButtonElement>(null);
  // App supplies fresh callbacks on every render. Observe the feed, not callback identity.
  const statsRef = useRef(fetchStats);
  statsRef.current = fetchStats;
  const logsRef = useRef(fetchErrorLogs);
  logsRef.current = fetchErrorLogs;
  useEffect(() => {
    let active = true;
    statsRef
      .current(period)
      .then((data) => {
        if (active) setStats(data);
      })
      .catch(() => {
        if (active) setStats(null);
      });
    return () => {
      active = false;
    };
  }, [period, records, resetVersion]);
  useEffect(() => {
    if (!history || !logsRef.current) return;
    let active = true;
    logsRef
      .current()
      .then((logs) => {
        if (!active) return;
        setErrorHistory(logs);
        setLogStatus('ready');
      })
      .catch(() => {
        if (active) setLogStatus('failed');
      });
    return () => {
      active = false;
    };
  }, [history, records, retry]);
  function openRequest(entry: RecordEntry) {
    setMissing(false);
    setSelected(entry.id);
    setDetail(entry);
  }
  useEffect(() => {
    if (!inspectId) return;
    setManagement(null);
    setHistory(false);
    setModel('');
    setStatus('');
    const entry = records.find((item) => item.id === inspectId);
    if (entry) openRequest(entry);
    else {
      setMissing(true);
      setDetail(undefined);
      setSelected('');
    }
    onInspected?.();
  }, [inspectId, onInspected, records]);
  const active: RecordEntry[] = history ? errorHistory : records;
  const currentStats = stats?.period === period ? stats : observedStats(records, period);
  const models = new Set([...active.map((r) => r.targetModel), ...currentStats.models.map((m) => m.model)]);
  if (model) models.add(model);
  const filtered = active.filter((r) => {
    if (model && r.targetModel !== model) return false;
    if (history) return true;
    if (status === 'error') return r.statusCode >= 400;
    if (status === 'fixed') return r.sanitizations.length > 0;
    if (status === 'pending') return r.statusCode < 400 && requestResult(r, lang).tone === 'warning';
    return true;
  });
  const logLoading = history && logStatus === 'loading';
  const canClear =
    active.length > 0 &&
    (!history || (!!clearErrorLogs && !logLoading && !clearingLogs && logStatus !== 'failed'));
  function closeManager() {
    setManagement(null);
    requestAnimationFrame(() => manageButton.current?.focus());
  }
  async function confirmAction(action: RecordAction) {
    if (action !== management || (action === 'errors') !== history) return;
    if (action !== 'reset' && !canClear) return;
    closeManager();
    setModel('');
    setSelected('');
    if (action === 'errors') {
      if (!clearErrorLogs) return;
      setClearingLogs(true);
      try {
        await clearErrorLogs();
        setErrorHistory([]);
        setLogStatus('ready');
        setRetry((n) => n + 1);
      } catch {
        setLogStatus('clearFailed');
      } finally {
        setClearingLogs(false);
      }
      return;
    }
    clear(action === 'reset');
    if (action === 'reset') setResetVersion((v) => v + 1);
  }
  function changeFeed(persisted: boolean) {
    if (history === persisted) return;
    setManagement(null);
    setHistory(persisted);
    setMissing(false);
    setModel('');
    setSelected('');
    if (persisted) setLogStatus('loading');
  }
  return (
    <div className="request-inspector">
      <UsageOverview
        period={period}
        setPeriod={setPeriod}
        stats={currentStats}
        records={records}
        model={model}
        limited={stats === null}
        gatewayReady={stats?.period === period}
      />
      {client && <UsageBudgetPanel client={client} period={period} records={records} />}
      <section className="request-feed" aria-label={L('请求列表', 'Request list')}>
        <div className="request-toolbar">
          {fetchErrorLogs && (
            <div className="segmented" role="group" aria-label={L('视图切换', 'Feed mode')}>
              <button
                type="button"
                className={!history ? 'on' : ''}
                aria-pressed={!history}
                onClick={() => changeFeed(false)}
              >
                <i
                  className={streaming ? 'connected' : ''}
                  title={streaming ? t.inspector.live : t.inspector.reconnecting}
                />
                {L('实时请求', 'Live feed')}
              </button>
              <button
                type="button"
                className={history ? 'on' : ''}
                aria-pressed={history}
                onClick={() => changeFeed(true)}
              >
                {L('异常日志', 'Error log')}
              </button>
            </div>
          )}
          {!fetchErrorLogs && <span>{streaming ? t.inspector.live : t.inspector.reconnecting}</span>}
          <select
            aria-label={L('模型筛选', 'Filter by model')}
            value={model}
            onChange={(e) => setModel(e.target.value)}
          >
            <option value="">{L('全部模型', 'All models')}</option>
            {Array.from(models)
              .filter(Boolean)
              .map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
          </select>
          {!history && (
            <select
              aria-label={L('状态筛选', 'Filter by status')}
              value={status}
              onChange={(e) => setStatus(e.target.value)}
            >
              <option value="">{L('全部状态', 'All statuses')}</option>
              <option value="error">{L('仅异常', 'Errors only')}</option>
              <option value="pending">{L('待核实', 'Unconfirmed')}</option>
              <option value="fixed">{L('仅触发守护', 'Guarded only')}</option>
            </select>
          )}
          {client && <HistoryBrowser client={client} />}
          <button
            ref={manageButton}
            type="button"
            className="manage"
            aria-haspopup="dialog"
            onClick={() => setManagement('choose')}
          >
            <FolderCog size={15} />
            {L('管理记录', 'Manage')}
          </button>
        </div>
        {management && (
          <RecordManager
            step={management}
            history={history}
            canClear={canClear}
            choose={setManagement}
            confirm={confirmAction}
            close={closeManager}
          />
        )}
        {missing && (
          <p className="request-hint" role="status">
            {L(
              '该请求已离开实时列表，可在异常日志中查找。',
              'Request no longer in the live feed. Check the error log.',
            )}
          </p>
        )}
        {!history && !streaming && fetchErrorLogs && (
          <p className="request-hint" role="status">
            {t.inspector.reconnecting}
          </p>
        )}
        {history && (
          <p className="request-hint">
            {L(
              '保留最近 200 条脱敏记录，含重试后成功的请求。',
              'The latest 200 redacted entries persist across restarts, including successful retries.',
            )}
          </p>
        )}
        {history && logStatus === 'clearFailed' && (
          <p className="request-hint error" role="alert">
            {L('清空失败，请重试。', 'Could not clear the log. Please retry.')}
          </p>
        )}
        {history && logStatus === 'failed' && (
          <p className="request-hint error" role="alert">
            {L('异常日志读取失败。', 'Error log unavailable.')}{' '}
            <button className="text-button" onClick={() => setRetry((n) => n + 1)}>
              {L('重试', 'Retry')}
            </button>
          </p>
        )}
        {logLoading ? (
          <p className="request-hint" role="status">
            {L('正在载入…', 'Loading…')}
          </p>
        ) : filtered.length > 0 ? (
          <div className="feed-list">
            <div className="request-columns request-labels" aria-hidden="true">
              <span>{t.inspector.col.time}</span>
              <span>
                {t.inspector.col.model} / {t.inspector.col.upstream}
              </span>
              <span>{t.inspector.col.status}</span>
              <span>Tokens</span>
              <span>{L('耗时', 'Duration')}</span>
            </div>
            {filtered.map((entry) => (
              <RequestRow
                key={entry.id}
                record={entry}
                selected={selected === entry.id}
                open={() => openRequest(entry)}
              />
            ))}
          </div>
        ) : active.length ? (
          <div className="request-empty">
            <span>{L('没有符合筛选条件的记录', 'No records match the current filters')}</span>
            <button
              className="text-button"
              onClick={() => {
                setStatus('');
                setModel('');
              }}
            >
              {L('重置筛选', 'Reset filters')}
            </button>
          </div>
        ) : history ? (
          logStatus !== 'failed' && (
            <div className="request-empty">{L('暂无异常日志', 'No entries in the error log')}</div>
          )
        ) : (
          <div className="request-empty">
            <Radio size={22} />
            <strong>{t.inspector.waiting}</strong>
            <span>{t.inspector.waitingDesc}</span>
          </div>
        )}
      </section>
      {detail && (
        <RequestDetails
          key={detail.id}
          record={active.find((r) => r.id === detail.id) ?? detail}
          close={() => setDetail(undefined)}
        />
      )}
    </div>
  );
}
