import { continuationReason, continuationSummary } from '../../feedback';
import type { RecordEntry, RedactedErrorLogEntry, StatsPeriod, UsageStats } from '../../api/client';
import { guardCount } from './constants';

export function diagnoseRecord(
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

export function observedStats(records: RecordEntry[], period: StatsPeriod): UsageStats {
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

export function requestResult(r: RecordEntry, lang: 'zh' | 'en') {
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
