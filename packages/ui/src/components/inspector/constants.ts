import type { RecordEntry, StatsPeriod } from '../../api/client';

export const compact = (n: number): string =>
  n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${+(n / 1000).toFixed(1)}K` : String(n);

// 用大白话说明每条静默修复规则干了什么（未收录的规则直接显示原名）
export const FIX_TEXT_ZH: Record<string, string> = {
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
  global_failover: '主模型请求失败，尝试全局备援',
  global_vision: '使用全局识图代读',
  image_rejected: '上游明确拒收图片',
  image_sidecar_unconfigured: '没有可用的生图供应商',
  image_sidecar_routed: '已选择图片生成模型',
  image_blocked: '已阻止无法处理的图片请求',
  vision_relay_failed: '识图代读失败',
  image_route_skipped: '已跳过不支持识图的模型',
  failover_triggered: '尝试切换线路',
  rate_limited: '上游限流',
  rate_limit_skipped: '跳过冷却中的密钥',
  transient_retry: '已在临时故障后重试',
  wait_extended: '已延长等待',
  replay_blocked: '已停止自动重发',
  circuit_breaker_skipped: '熔断跳过异常节点',
  key_rotated: '同厂商多 Key 池自动轮转',
  context_overflow_failover: '上下文超限，已切换到备援模型',
  context_overflow_compacted: '上下文超限，已压缩历史记录并重试',
  response_control_filtered: '过滤不安全的响应内容',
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
  tool_arg_coerced: '本地修复工具参数',
};

export const FIX_TEXT_EN: Record<string, string> = {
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
  global_failover: 'Primary request failed, attempting the global backup',
  global_vision: 'Using the global image reader',
  image_rejected: 'Provider rejected image input',
  image_sidecar_unconfigured: 'No image provider available',
  image_sidecar_routed: 'Image generation model selected',
  image_blocked: 'Blocked unsupported image request',
  vision_relay_failed: 'Image reader failed',
  image_route_skipped: 'Skipped models without image input',
  failover_triggered: 'Route change attempted',
  rate_limited: 'Upstream rate limit',
  rate_limit_skipped: 'Skipped cooling key',
  transient_retry: 'Transient failure retried',
  wait_extended: 'Wait extended',
  replay_blocked: 'Automatic replay stopped',
  circuit_breaker_skipped: 'Skipped open-circuit upstream',
  key_rotated: 'Rotated to next healthy key in pool',
  context_overflow_failover: 'Escalated on context overflow (400)',
  context_overflow_compacted: 'Emergency-compacted history on context overflow & retried',
  response_control_filtered: 'Response content filtered',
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

export const PERIODS_ZH: [StatsPeriod, string][] = [
  ['day', '今日'],
  ['week', '近 7 天'],
  ['month', '近 30 天'],
  ['year', '近 365 天'],
];

export const PERIODS_EN: [StatsPeriod, string][] = [
  ['day', 'Today'],
  ['week', '7 Days'],
  ['month', '30 Days'],
  ['year', '365 Days'],
];

// 前 6 列各对应一类规则（第 6 列聚合故障转移/瞬时重试/熔断跳过）；末列收纳鉴权净化及其余未列出规则
export const MAIN: string[][] = [
  ['synergy_routed', 'global_vision', 'vision_relayed', 'subagent_routed', 'fast_tier_routed'],
  ['schema_int64_coerced'],
  ['schema_cleanup', 'tool_arg_coerced', 'tool_arguments_missing', 'tool_arguments_retry'],
  ['max_tokens_clamped', 'history_images_pruned', 'history_tool_output_folded'],
  ['thinking_effort_mapped', 'thinking_runaway_rescued', 'desktop_handoff', 'continuation_stopped'],
  [
    'global_failover',
    'failover_triggered',
    'rate_limited',
    'rate_limit_skipped',
    'transient_retry',
    'wait_extended',
    'replay_blocked',
    'circuit_breaker_skipped',
    'key_rotated',
    'context_overflow_failover',
    'context_overflow_compacted',
  ],
];

export const ALL_MAIN = new Set(MAIN.flat());
export const COLUMNS_ZH = ['协同编排', '整数修复', '定义清洗', '长度钳位', '思考映射', '防断流', '鉴权净化'];
export const COLUMNS_EN = ['Synergy', 'Int64 Fix', 'Schema', 'Clamp', 'Thinking', 'Anti-Drop', 'Auth/Other'];

export const guarded = (x: RecordEntry, i: number): number =>
  x.sanitizations.reduce((n, s) => {
    const hit = i < MAIN.length ? MAIN[i]!.includes(s.rule) : !ALL_MAIN.has(s.rule);
    return n + (hit ? s.count || 1 : 0);
  }, 0);

export function guardCount(r: RecordEntry) {
  return r.sanitizations.reduce((n, event) => n + (event.count || 1), 0);
}

export function duration(n: number) {
  return n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 1 : 2) + ' s' : Math.round(n) + ' ms';
}
