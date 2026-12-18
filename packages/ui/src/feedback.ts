import type { RecordEntry, ContinuationTrace, SanitizerAuditEvent } from './api/client';

export function repeatedToolCall(event: SanitizerAuditEvent) {
  return event.rule === 'response_control_filtered' && event.detail === 'Blocked a repeated tool call ID before execution';
}

export function toolWarning(record: Pick<RecordEntry, 'sanitizations' | 'responseState'>) {
  const audits = record.sanitizations ?? [];
  if (audits.some(repeatedToolCall)) return 'duplicate';
  if (!audits.some(e => e.rule === 'tool_arguments_missing')) return;
  // Older gateways could request a replacement. Do not alert on a corrected tool call.
  if (record.responseState === 'tool' && audits.some(e => e.rule === 'tool_arguments_retry')) return;
  return 'missing';
}

export function failureHint(code: number, lang: string) {
  const zh = lang === 'zh';
  switch (code) {
    case 401:
    case 403:
      return zh ? '检查供应商密钥和模型权限' : 'Check provider credentials and model access';
    case 402:
      return zh ? '检查账户余额或切换供应商' : 'Check credit or switch providers';
    case 429:
      return zh ? '请求受限，请查看冷却时间与工具回执' : 'Rate limited. Check the cooldown and tool results';
    case 413:
      return zh ? '请缩短上下文或改用更长窗口的模型' : 'Shorten the context or use a larger model window';
    default:
      return zh ? '请查看请求详情，检查模型与网络' : 'Inspect the request and check the model and network';
  }
}

// Resolve only the matching failure. A successful call to another model is not evidence of recovery.
export function nextFailure(previous: RecordEntry | null, event: RecordEntry) {
  if (event.statusCode >= 400 && event.statusCode !== 499) return event;
  if (event.statusCode >= 200 && event.statusCode < 300 && toolWarning(event)) return event;
  if (
    event.statusCode >= 200 &&
    event.statusCode < 300 &&
    previous?.slotId === event.slotId &&
    previous.upstreamId === event.upstreamId &&
    previous.targetModel === event.targetModel
  )
    return null;
  return previous;
}

export function adminFailure(status: number, lang: string) {
  const zh = lang === 'zh';
  const hint =
    status === 401 || status === 403
      ? zh
        ? '请检查管理令牌和操作权限'
        : 'Check the admin token and permissions'
      : status === 409
        ? zh
          ? '配置已变更，请核对最新内容后重试'
          : 'Configuration changed. Review the latest values and retry'
        : status === 400
          ? zh
            ? '请检查必填项、地址和配置格式'
            : 'Check required fields, addresses and configuration format'
          : status === 404
            ? zh
              ? '项目已不存在，请刷新后重试'
              : 'Item no longer exists. Refresh and retry'
            : zh
              ? '请检查网关状态后重试'
              : 'Check the gateway and retry';
  return 'HTTP ' + status + ' · ' + hint;
}

export type RestartReason = 'routes' | 'apply' | 'restore' | 'direct' | 'mcp';
export function addRestartReason(current: RestartReason[], reason: RestartReason): RestartReason[] {
  if (reason === 'restore' || reason === 'direct') return [reason];
  if (reason === 'apply') return current.includes('mcp') ? ['apply', 'mcp'] : ['apply'];
  return current.includes(reason) ? current : [...current, reason];
}

export function requestNotice(record: RecordEntry) {
  if (record.statusCode >= 400) return record.statusCode === 499 ? 'none' : 'failure';
  if (toolWarning(record)) return 'tool';
  if (record.sanitizations.some((e) => e.rule === 'image_sidecar_unconfigured')) return 'image';
  if (record.continuity) return ['blocked', 'stalled', 'unconfirmed', 'incomplete'].includes(record.continuity.state) ? 'thought' : 'none';
  const event = record.sanitizations.find(e => e.rule === 'thinking_runaway_rescued' || e.rule === 'continuation_stopped');
  if (event && (!event.continuation || ['incomplete', 'failed'].includes(event.continuation.outcome))) return 'thought';
  return 'none';
}

export function continuationReason(detail: string, lang: string): string {
  const zh = lang === 'zh';
  if (detail === 'blocked') return zh ? '已拦截中断后的重复操作' : 'Repeated action blocked after interruption';
  if (detail === 'stalled') return zh ? '连续三次中断，未收到新工具回执' : 'Three interruptions without new tool results';
  if (detail === 'unconfirmed') return zh ? '30 秒内未收到 Desktop 的后续请求' : 'No follow-up from Desktop within 30 seconds';
  if (detail === 'incomplete') return zh ? '未收到完整答复' : 'No complete reply received';
  if (detail.includes('repetition_loop')) return zh ? '检测到重复推理' : 'Repeated reasoning detected';
  if (detail.includes('max_tokens')) return zh ? '输出额度已耗尽，尚无正文' : 'Output budget exhausted before an answer';
  if (detail.includes('thought_time')) return zh ? '达到前置思考时限' : 'Initial thinking time limit reached';
  if (detail.includes('thought_limit')) return zh ? '达到思考字符上限' : 'Reasoning character limit reached';
  return zh ? '思考守护介入' : 'Thought guard triggered';
}

export function continuationSummary(t: ContinuationTrace, lang: string) {
  const zh = lang === 'zh';
  const action = {
    handoff: zh ? '交还 Desktop 接续' : 'Handed back to Desktop',
    quick: zh ? '尽快收尾' : 'Finish quickly',
    limited: zh ? '受限接续' : 'Limited continuation',
    stop: zh ? '停止追加' : 'Stopped',
  }[t.action];
  if (t.action === 'handoff') return [action, continuationReason(t.trigger, lang)].join(' · ');
  const result = {
    answer: zh ? '已返回正文，正确性未核验' : 'Answer returned, accuracy unverified',
    tool: zh ? '已返回工具调用，请在 Antigravity 核对结果' : 'Tool call returned. Check the result in Antigravity',
    incomplete: zh ? '未完成，请核对剩余任务' : 'Incomplete. Check remaining work',
    cancelled: zh ? '已取消' : 'Cancelled',
    failed: zh ? '接续失败' : 'Continuation failed',
  }[t.outcome];
  const cost = zh ? `追加 ${t.extra} 次，${t.elapsedMs} 毫秒` : `Extra requests ${t.extra}, ${t.elapsedMs} ms`;
  return [action, result, cost, !t.usageComplete && (zh ? '用量不完整' : 'Partial usage')].filter(Boolean).join(' · ');
}
