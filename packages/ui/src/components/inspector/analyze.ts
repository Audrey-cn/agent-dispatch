import { continuationReason, continuationSummary, repeatedToolCall, toolWarning } from '../../feedback';
import type { RecordEntry, RedactedErrorLogEntry, SanitizerAuditEvent, Slot, StatsPeriod, Upstream, UsageStats } from '../../api/client';
import { guardCount } from './constants';

import { parseModelEffort } from '../../../../core/src/sanitizer/effort';
import { estimateReferenceUsd } from '../../../../core/src/inspector/builtin-pricing';

export function recordOutputTokPerSec(r: Pick<RecordEntry, 'usage' | 'billing' | 'totalMs' | 'firstOutputMs' | 'ttfbMs'>) {
  const tokens = r.usage?.candidatesTokenCount ?? r.billing?.at(-1)?.usage?.candidatesTokenCount ?? 0;
  const genMs = r.totalMs - (r.firstOutputMs ?? r.ttfbMs ?? 0);
  if (tokens > 0 && Number.isFinite(genMs) && genMs >= 150) {
    return Math.round((tokens / (genMs / 1000)) * 10) / 10;
  }
}

export function recordThinkingEffort(r: Pick<RecordEntry, 'sanitizations' | 'slotId' | 'targetModel'>) {
  for (const audit of r.sanitizations) {
    if (audit.rule !== 'thinking_effort_mapped') continue;
    const mapped = /\bto (low|medium|high|xhigh|max)\b/i.exec(audit.detail);
    if (mapped) return mapped[1]!.toLowerCase();
  }
  return parseModelEffort(r.slotId).effort ?? parseModelEffort(r.targetModel).effort;
}

export function recordReferenceUsd(r: RecordEntry) {
  if (r.billing?.length) {
    let sum: number | undefined;
    for (const call of r.billing) {
      const cost = call.estimatedUsd ?? call.referenceUsd;
      if (cost !== undefined) sum = (sum ?? 0) + cost;
    }
    return sum;
  }
  if (r.usage) return estimateReferenceUsd(r.targetModel || r.slotId, r.usage, { timestamp: r.timestamp })?.usd;
}

export type ConfigureRequest = (role:'vision'|'failure'|'search'|'image'|'guard'|'context', slotId:string, upstreamId?:string) => void;

export interface SuspectedContextCeiling {
  slotId: string;
  slotName: string;
  upstreamName: string;
  count: number;
  currentMaxTokens: number;
  recommendedMaxTokens: number;
  recommendedMaxOutputTokens: number;
  maxSuccessTokens?: number;
  shortChatSucceeded: boolean;
}

export interface RepeatedFirstChunkTimeout {
  upstreamId: string;
  upstreamName: string;
  count: number;
  bufferedLikely: boolean;
  recommendedSec: number;
}

const FIRST_CHUNK_TIMEOUT_WINDOW_MS = 24 * 60 * 60 * 1000;
const FIRST_CHUNK_TIMEOUT_THRESHOLD = 3;

export function detectRepeatedFirstChunkTimeout(
  records: readonly RecordEntry[],
  upstreams: readonly Upstream[],
  now = Date.now(),
): RepeatedFirstChunkTimeout | null {
  const cutoff = now - FIRST_CHUNK_TIMEOUT_WINDOW_MS;
  const recent = records.filter(r => {
    const ts = Date.parse(r.timestamp);
    return Number.isFinite(ts) ? ts >= cutoff : true;
  });
  const counts = new Map<string, { count: number; name: string; latestTs: number }>();
  for (const r of recent) {
    if (r.statusCode !== 504 || (r.errorMessage || '').toLowerCase() !== 'upstream first-chunk timeout') continue;
    if (!r.upstreamId) continue;
    const ts = Date.parse(r.timestamp) || 0;
    const prev = counts.get(r.upstreamId);
    if (!prev) counts.set(r.upstreamId, { count: 1, name: r.upstreamName || r.upstreamId, latestTs: ts });
    else {
      prev.count++;
      if (ts > prev.latestTs) { prev.latestTs = ts; prev.name = r.upstreamName || prev.name; }
    }
  }
  const byId = new Map(upstreams.map(u => [u.id, u]));
  const candidates = [...counts.entries()]
    .filter(([id, info]) => {
      if (info.count < FIRST_CHUNK_TIMEOUT_THRESHOLD) return false;
      const u = byId.get(id);
      return !!u?.enabled && (u.ttfbTimeoutMs ?? 0) < 90_000;
    })
    .sort((a, b) => b[1].latestTs - a[1].latestTs || b[1].count - a[1].count);
  if (!candidates.length) return null;
  const [upstreamId, info] = candidates[0]!;
  const bufferedLikely = recent.some(r =>
    r.upstreamId === upstreamId && r.statusCode >= 200 && r.statusCode < 300
    && r.ttfbMs !== undefined && r.ttfbMs >= 25_000 && Math.abs(r.totalMs - r.ttfbMs) <= 1_500);
  return {
    upstreamId,
    upstreamName: byId.get(upstreamId)?.name || info.name,
    count: info.count,
    bufferedLikely,
    recommendedSec: 90,
  };
}

const CONTEXT_CEILING_WINDOW_MS = 24 * 60 * 60 * 1000;
const CONTEXT_CEILING_THRESHOLD = 2;

export function recordEstimatedInputTokens(r: Entry): number | undefined {
  if ('usage' in r && typeof r.usage?.promptTokenCount === 'number' && r.usage.promptTokenCount > 0) {
    return r.usage.promptTokenCount;
  }
  if ('estimatedInputTokens' in r && typeof r.estimatedInputTokens === 'number' && r.estimatedInputTokens > 0) {
    return r.estimatedInputTokens;
  }
  const summary = 'inboundSummary' in r ? r.inboundSummary : undefined;
  if (summary && typeof summary.estimatedInputTokens === 'number' && summary.estimatedInputTokens > 0) {
    return summary.estimatedInputTokens;
  }
  return undefined;
}

export function recordTurnCount(r: Entry): number | undefined {
  if ('turnCount' in r && typeof r.turnCount === 'number' && r.turnCount > 0) return r.turnCount;
  const summary = 'inboundSummary' in r ? r.inboundSummary : undefined;
  if (summary && typeof summary.turnCount === 'number' && summary.turnCount > 0) return summary.turnCount;
  return undefined;
}

export function isContextOverflowError(r: Entry): boolean {
  const msg = (r.errorMessage || '').toLowerCase();
  return (
    r.statusCode === 413 ||
    /context[_ ](?:length[_ ]exceeded|window[_ ]exceeded|overflow)|maximum context length|exceeds? (?:the )?(?:maximum )?context|too many (?:input )?tokens|prompt is too long/i.test(
      msg,
    )
  );
}

export function isSuspectedContextCeiling403(r: Entry): boolean {
  if (r.statusCode !== 403) return false;
  const raw = (r.errorMessage || '').trim().toLowerCase();
  const bare403 = !raw || /^upstream returned http 403\s*:?\s*$/.test(raw);
  if (!bare403) return false;
  const tokens = recordEstimatedInputTokens(r);
  const turns = recordTurnCount(r);
  return (
    (tokens !== undefined && tokens >= 40_000) ||
    (turns !== undefined && turns >= 24) ||
    (r.toolCount >= 30 && r.totalMs >= 2_000)
  );
}

export function detectSuspectedContextCeiling(
  records: readonly RecordEntry[],
  slots: readonly Slot[],
  now = Date.now(),
): SuspectedContextCeiling | null {
  const cutoff = now - CONTEXT_CEILING_WINDOW_MS;
  const recent = records.filter(r => {
    const ts = Date.parse(r.timestamp);
    return Number.isFinite(ts) ? ts >= cutoff : true;
  });
  const bySlot = new Map<string, {
    count: number;
    latestTs: number;
    upstreamName: string;
    minFailedTokens?: number;
  }>();
  for (const r of recent) {
    if (!r.slotId) continue;
    if (!isSuspectedContextCeiling403(r) && !isContextOverflowError(r)) continue;
    const ts = Date.parse(r.timestamp) || 0;
    const tokens = recordEstimatedInputTokens(r);
    const prev = bySlot.get(r.slotId);
    if (!prev) {
      bySlot.set(r.slotId, {
        count: 1,
        latestTs: ts,
        upstreamName: r.upstreamName || r.upstreamId,
        minFailedTokens: tokens,
      });
    } else {
      prev.count++;
      if (ts > prev.latestTs) {
        prev.latestTs = ts;
        prev.upstreamName = r.upstreamName || prev.upstreamName;
      }
      if (tokens !== undefined && (prev.minFailedTokens === undefined || tokens < prev.minFailedTokens)) {
        prev.minFailedTokens = tokens;
      }
    }
  }
  const slotById = new Map(slots.map(s => [s.slotId, s]));
  const candidates = [...bySlot.entries()]
    .filter(([slotId, info]) => info.count >= CONTEXT_CEILING_THRESHOLD && slotById.has(slotId))
    .sort((a, b) => b[1].latestTs - a[1].latestTs || b[1].count - a[1].count);

  for (const [slotId, info] of candidates) {
    const slot = slotById.get(slotId)!;
    const successes = recent.filter(r => r.slotId === slotId && r.statusCode >= 200 && r.statusCode < 300);
    let maxSuccessTokens: number | undefined;
    for (const ok of successes) {
      const tokens = recordEstimatedInputTokens(ok);
      if (tokens !== undefined && (maxSuccessTokens === undefined || tokens > maxSuccessTokens)) {
        maxSuccessTokens = tokens;
      }
    }
    let recommendedMaxTokens = 90_000;
    if (maxSuccessTokens !== undefined && maxSuccessTokens >= 24_000) {
      recommendedMaxTokens = Math.max(32_000, Math.floor(maxSuccessTokens / 10_000) * 10_000);
    } else if (info.minFailedTokens !== undefined && info.minFailedTokens >= 40_000) {
      recommendedMaxTokens = Math.max(32_000, Math.floor((info.minFailedTokens * 0.85) / 10_000) * 10_000);
    }
    if (slot.maxTokens <= recommendedMaxTokens + 8_000) continue;
    const recommendedMaxOutputTokens = Math.max(
      1_024,
      Math.min(slot.maxOutputTokens, Math.floor(recommendedMaxTokens / 2)),
    );
    return {
      slotId,
      slotName: slot.displayName || slot.slotId,
      upstreamName: info.upstreamName,
      count: info.count,
      currentMaxTokens: slot.maxTokens,
      recommendedMaxTokens,
      recommendedMaxOutputTokens,
      maxSuccessTokens,
      shortChatSucceeded: successes.length > 0,
    };
  }
  return null;
}

type Entry = RecordEntry | RedactedErrorLogEntry;
type Language = 'zh' | 'en';

export function backupReturned(r: Entry) {
  if (r.statusCode < 200 || r.statusCode >= 300) return false;
  if (r.billing?.length)
    return r.billing.some(c => (c.backup || c.role === 'backup') && !c.skipped &&
      c.upstreamId === r.upstreamId && c.model === r.targetModel &&
      c.statusCode !== undefined && c.statusCode >= 200 && c.statusCode < 300);
  // Older diagnostics lack the call breakdown. A default-slot alias also
  // generates failover_triggered, so that event alone cannot confirm a backup.
  return r.sanitizations?.some(a => a.rule === 'global_failover' || a.rule === 'context_overflow_failover' ||
    (a.rule === 'failover_triggered' && a.detail?.startsWith('Trying the next upstream after HTTP ')));
}

function hasRetry(r: Entry) {
  return r.sanitizations?.some(a => [
    'transient_retry', 'tool_arguments_retry', 'context_overflow_compacted', 'key_rotated',
    'stream_options_downgraded', 'prompt_cache_downgraded',
  ].includes(a.rule));
}

export function recoveryDetail(a: SanitizerAuditEvent, lang: Language) {
  const zh = lang === 'zh';
  if (a.rule === 'wait_extended') {
    const match = /^(first|idle) (\d+) -> (\d+) ms$/.exec(a.detail);
    if (!match) return a.detail;
    const stage = match[1] === 'first' ? (zh ? '首包' : 'First chunk') : (zh ? '断流' : 'Idle');
    const seconds = Number(match[2]) / 1000 + ' → ' + Number(match[3]) / 1000;
    return zh ? `${stage}等待 ${seconds} 秒，继续等待同一请求。` : `${stage} timeout ${seconds}s. Kept waiting on the same request.`;
  }
  if (a.rule === 'replay_blocked') {
    if (a.detail.startsWith('Delivery uncertain')) return zh ? '无法确认上游是否已处理请求。' : 'Upstream processing is uncertain.';
    if (a.detail.startsWith('Response started')) return zh ? '上游已开始响应，可能已产生费用。' : 'The response started. Charges may apply.';
    return a.detail;
  }
  if (repeatedToolCall(a))
    return zh ? '工具调用 ID 重复，已拦截重复项。请核对首次调用的结果。'
      : 'A repeated tool call ID was blocked. Check the result of the first call.';
  if (a.rule === 'tool_arg_coerced' && a.detail === 'Normalized unambiguous required tool argument names locally')
    return zh ? '已在本地匹配必填参数名，本次修复未追加模型请求。'
      : 'Required argument names were matched locally without an extra model request for this repair.';
  if (a.rule === 'tool_arguments_missing' && a.detail === 'Blocked an incomplete tool call before execution')
    return zh ? '已拦截必填参数缺失或有歧义的调用。' : 'A call with missing or ambiguous required arguments was blocked.';
  return a.detail;
}

export function configurationLinks(r: RecordEntry) {
  const has = (...rules:string[]) => r.sanitizations.some(a=>rules.includes(a.rule));
  const links: Array<Parameters<ConfigureRequest>[0]> = [];
  if (has('image_sidecar_unconfigured','image_sidecar_routed')) links.push('image');
  if (has('web_search_unavailable','web_search_routed','web_search_synthesized')) links.push('search');
  if (has('image_rejected','image_blocked','vision_relay_failed','vision_relayed','global_vision')) links.push('vision');
  if (has('backup_unavailable','global_failover','context_overflow_failover') ||
      r.billing?.some(c => c.backup || c.role === 'backup') || backupReturned(r)) links.push('failure');
  if (r.statusCode === 504 && ['upstream first-chunk timeout', 'upstream stream stalled (idle watchdog)'].includes((r.errorMessage || '').toLowerCase()))
    links.push('guard');
  if (isSuspectedContextCeiling403(r) || isContextOverflowError(r))
    links.push('context');
  return links;
}

export function diagnoseRecord(
  r: Entry,
  lang: Language,
): { title: string; advice: string; tone: 'error' | 'amber' } | null {
  const diagnosis = diagnoseOutcome(r, lang);
  const blocked = r.sanitizations.find(a => a.rule === 'replay_blocked');
  if (!blocked) return diagnosis;
  const advice = lang === 'zh' ? '为避免重复计费或执行工具，网关已停止自动重发。请先核对工具回执和用量。'
    : 'The gateway stopped automatic replay to avoid duplicate charges or tool actions. Check tool results and usage.';
  return diagnosis ? { ...diagnosis, advice: [diagnosis.advice, advice].filter(Boolean).join(' ') }
    : { tone: 'amber', title: lang === 'zh' ? '已停止自动重发' : 'Automatic replay stopped', advice };
}

function diagnoseOutcome(
  r: Entry,
  lang: Language,
): { title: string; advice: string; tone: 'error' | 'amber' } | null {
  const L = (zh: string, en: string) => (lang === 'zh' ? zh : en);
  const code = r.statusCode;
  const msg = (r.errorMessage || '').toLowerCase();
  const has = (rule:string) => r.sanitizations.some(a=>a.rule === rule);
  if (code === 504) {
    const caution = has('replay_blocked') ? '' : L('请先核对执行结果和用量，避免重复提交。', ' Check results and usage before resubmitting.');
    if (msg === 'upstream first-chunk timeout')
      return { tone: 'error', title: L('网关等待首包超时', 'Gateway first-chunk timeout'),
        advice: L('网关在时限内未收到首个数据包。请检查供应商响应速度和网络。', 'The first chunk did not arrive in time. Check provider latency and connectivity.') + caution };
    if (msg === 'upstream stream stalled (idle watchdog)')
      return { tone: 'error', title: L('网关断流超时', 'Gateway stream idle timeout'),
        advice: L('响应流已开始，随后长时间没有新数据。可在「扩展能力」检查断流超时设置。', 'The stream started, then stopped sending data. Check the idle timeout in Capabilities.') + caution };
    if (/^upstream returned http 504\b/.test(msg))
      return { tone: 'error', title: L('上游返回超时', 'Upstream returned a timeout'),
        advice: L('供应商返回了 HTTP 504。请检查上游服务状态和代理。', 'The provider returned HTTP 504. Check the upstream service and proxy.') + caution };
    return { tone: 'error', title: L('请求超时', 'Request timed out'),
      advice: L('超时位置未知，请检查调用明细。', 'The timeout source is unknown. Check the call breakdown.') + caution };
  }
  const toolIssue = toolWarning(r);
  if (code >= 200 && code < 300 && toolIssue) {
    const state = r.responseState ?? r.continuity?.state;
    const returned = state === 'tool' ? L('已转交其他工具调用。', 'Other tool calls were sent. ')
      : state === 'answer' ? L('已返回文字，任务完成情况待核对。', 'Text returned. The task outcome is unverified. ') : '';
    return {
      tone: 'amber',
      title: toolIssue === 'duplicate' ? L('重复工具调用已拦截', 'Duplicate tool call blocked')
        : L('工具必填参数异常，已拦截', 'Tool call blocked for invalid required arguments'),
      advice: returned + L('请核对工具回执，仅处理未完成的步骤，避免重复执行整批操作。', 'Check tool results and handle only unfinished steps. Avoid repeating the entire batch.'),
    };
  }
  if (code === 502 && msg === 'upstream returned incomplete tool arguments')
    return { tone: 'error', title: L('工具参数不完整', 'Incomplete tool arguments'),
      advice: L('请核对已收到的工具调用和执行结果，避免重复整批操作。', 'Check earlier tool calls and results. Avoid repeating the entire batch.') };
  if ((code === 408 || code >= 500) && has('replay_blocked'))
    return { tone: 'error', title: L('上游处理结果待核对', 'Upstream outcome uncertain'),
      advice: L('请检查供应商连接和代理。', 'Check the provider connection and proxy.') };
  if (has('image_sidecar_unconfigured'))
    return {tone:'amber', title:L('未生成图片','Image not generated'),
      advice:L('未找到可用的生图供应商。请在扩展能力中检查图片生成设置。','Review the image provider under Capabilities → Image generation.')};
  if (has('web_search_unavailable'))
    return { tone:'amber',title:L('联网搜索不可用','Web search unavailable'),
      advice:L('检查当前模型的搜索支持、工具限制或指定服务。网关不会自动改用其他搜索账号。','Check model support, tool restrictions and the configured service. No alternate search account is selected automatically.') };
  if (code >= 200 && code < 300 && has('image_rejected') && has('vision_relayed'))
    return {tone:'amber',title:L('主模型拒收图片，已代读','Primary rejected images. Reader used.'),
      advice:L('本次已将代读结果交回主模型。重新验证识图通过后可恢复原生识图。','The primary received the description. Retest to restore native vision.')};
  if (has('image_rejected') && !has('vision_relay_failed') && !has('vision_relayed'))
    return {
      tone: 'amber',
      title: L('模型不接受图片', 'Model does not accept images'),
      advice: L(
        '请在扩展能力中设置识图代读，或在模型编辑的高级设置中检查图片处理与识图验证。编排组可更换视觉辅助。',
        'Image delivery to this model is paused. In Model routing, edit Image handling to retest the primary or choose a reader. Groups can change the vision role.',
      ),
    };
  if (code === 400 && r.sanitizations.some(a => a.rule === 'image_blocked'))
    return {
      tone: 'amber',
      title: L('本地图片发送限制（HTTP 400）', 'Image delivery blocked locally (HTTP 400)'),
      advice: L(
        '在「模型编排」检查图片代读或视觉辅助，确认目标可用且已关闭图片占位。请使用内联图片或可公开访问的图片链接。',
        'Check the vision relay or vision role and turn off placeholders on the reader. Use inline images or public image URLs.',
      ),
    };
  if (code === 400 && /function_?response\.parts\[\d+\]/.test(msg) && /unknown name|cannot find field/.test(msg))
    return {
      tone: 'error',
      title: L('上游拒绝工具附件格式（HTTP 400）', 'Invalid tool attachment format (HTTP 400)'),
      advice: L(
        '请核对 Google 工具返回格式。附件数组只接受媒体，文字说明应放入工具响应对象。可复制脱敏诊断包排查。',
        'Check Google tool responses. Keep only media in the attachment array and place captions in the response object.',
      ),
    };
  if ((code === 400 || code === 422 || code >= 500) && r.sanitizations.some(a => a.rule === 'vision_relay_failed'))
    return {
      tone: 'error',
      title: L(`图片代读失败（HTTP ${code}）`, `Vision relay failed (HTTP ${code})`),
      advice: L(
        '本次已停止。请检查代读服务的连接和识图测试结果。网关没有把完整会话转交给代读模型。',
        'The request stopped. Check the reader connection and vision test. The full conversation was not sent to the reader.',
      ),
    };
  if (isSuspectedContextCeiling403(r)) {
    const tokens = recordEstimatedInputTokens(r);
    const turns = recordTurnCount(r);
    const scale = [
      tokens ? L(`约 ${Math.round(tokens / 1000)}K tokens`, `~${Math.round(tokens / 1000)}K tokens`) : '',
      turns ? L(`${turns} 轮`, `${turns} turns`) : '',
    ].filter(Boolean).join(' · ');
    const scalePrefix = scale ? L(`本次请求规模较大（${scale}），`, `This request was large (${scale}) and `) : '';
    return {
      tone: 'error',
      title: L('疑似上下文超出中转隐性上限（HTTP 403）', 'Likely exceeded relay context ceiling (HTTP 403)'),
      advice: scalePrefix + L(
        '上游返回空体 403（非典型密钥错误）。若短对话/新对话正常、仅长对话触发，通常说明中转渠道的实际可用窗口低于标准值。建议调小该模型组的上下文上限以提前触发自动压缩，旧对话可先执行 /compact。',
        'the upstream returned an empty HTTP 403 (atypical for key errors). If new or short chats succeed, the relay likely enforces a smaller effective context window than advertised. Lower this slot\'s context window so the client compacts earlier, and compact long threads first.',
      ),
    };
  }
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
        (r.hasToolResult || has('replay_blocked')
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
  if (isContextOverflowError(r))
    return {
      tone: 'amber',
      title: L('上下文超出上游模型窗口上限', 'Request exceeded upstream context window'),
      advice: L(
        '请缩短历史对话、移除旧图片，或调小该模型组的上下文上限以提前触发客户端自动压缩。',
        'Shorten the conversation, remove earlier images, or lower this slot\'s context window so the client compacts earlier.',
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
  if (r.responseState === 'incomplete')
    return {
      tone: 'amber', title: continuationReason('incomplete', lang),
      advice: L('请先核对已有输出与工具回执，避免重复执行。', 'Review received output and tool results before taking further action.'),
    };
  if (backupReturned(r)) {
    const primary = r.failoverAttempts?.at(-1);
    const route = [primary && [primary.model, primary.statusCode && 'HTTP ' + primary.statusCode].filter(Boolean).join(' · '),
      [r.upstreamName, r.targetModel, 'HTTP ' + r.statusCode].filter(Boolean).join(' · ')].filter(Boolean).join(' → ');
    return {
      tone: 'amber',
      title: has('global_failover') ? L('全局备援已接手请求', 'Global backup took over') : L('备援已返回响应', 'Backup returned a response'),
      advice: route + L('。请在调用明细中核对各次请求的用量。', '. Check each call in the usage breakdown.'),
    };
  }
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
  if (hasRetry(r))
    return {
      tone: 'amber', title: L('重试后已收到响应', 'Response received after retry'),
      advice: L('请分别核对每次调用的用量和工具回执。', 'Check usage and tool results for each call.'),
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
  const toolIssue = toolWarning(r);
  if (toolIssue === 'duplicate') return { tone: 'warning', label: L('拦截重复调用', 'Duplicate blocked') };
  if (toolIssue === 'missing') return { tone: 'warning', label: L('工具参数异常', 'Invalid tool arguments') };
  if (state === 'handoff') return { tone: 'warning', label: L('等待接续', 'Handoff') };
  if (r.sanitizations?.some(a=>a.rule === 'image_sidecar_unconfigured'))
    return {tone:'warning',label:L('未生成图片','Image not generated')};
  if (state && ['incomplete', 'blocked', 'stalled', 'unconfirmed'].includes(state))
    return { tone: 'warning', label: continuationReason(state, lang) };
  const rules = new Set(r.sanitizations?.map(a=>a.rule));
  if (rules.has('replay_blocked')) return { tone:'warning', label:L('已停止自动重发','Replay stopped') };
  if (rules.has('web_search_unavailable')) return { tone:'warning', label:L('未联网','No search') };
  if (backupReturned(r))
    return { tone:'ok',label:L('备援接手','Backup used') };
  if (rules.has('vision_relayed')) return { tone:'ok', label:L('已代读','Image read') };
  if (hasRetry(r))
    return { tone:'ok', label:L('重试后返回','After retry') };
  if (rules.has('tool_arg_coerced') && state === 'tool') return { tone:'ok', label:L('参数已修复','Arguments repaired') };
  if (rules.has('wait_extended')) return { tone:'ok', label:L('延长等待后返回','After extra wait') };
  if (state === 'tool') return { tone: 'ok', label: L('工具调用', 'Tool sent') };
  if (state === 'answer') return { tone: 'ok', label: L('返回正文', 'Answer') };
  return { tone: 'ok', label: L('成功 · 结果未跟踪', 'OK · Untracked') };
}
