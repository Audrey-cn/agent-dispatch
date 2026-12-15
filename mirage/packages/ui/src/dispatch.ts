import type { DispatchAPI, DispatchKind, DispatchRoute, DispatchTask, HeadlessAccess, HeadlessControl } from './api/client';
import type { Lang } from './i18n';

export type Runtime = Awaited<ReturnType<DispatchAPI['status']>>;
export type Executor = 'api' | 'claude';
export type ModelSubmission = {
  kind: Exclude<DispatchKind, 'count' | 'json'>;
  text: string;
  routes: DispatchRoute[];
  executor?: Executor;
};
export type Submission =
  | { kind: 'count' | 'json'; text: string }
  | ModelSubmission;
export const routeLimit = 3;
export const textLimit = 16 * 1024;

export function checkInput(text: string) {
  const bytes = new TextEncoder().encode(text).byteLength;
  const issue = bytes > textLimit ? 'size' : /[\0\ud800-\udfff]/u.test(text) ? 'invalid' : !text.trim() ? 'empty' : null;
  return { bytes, issue };
}

// Do not silently repoint a reviewed request when routing changes in another window.
export function pinnedRoute(routes: DispatchRoute[], chosen?: DispatchRoute) {
  if (!chosen || chosen.blocked) return;
  return routes.find((route) => !route.blocked && route.id === chosen.id && route.slot === chosen.slot &&
    route.provider === chosen.provider && route.model === chosen.model && route.poolId === chosen.poolId &&
    route.inputPrice === chosen.inputPrice && route.outputPrice === chosen.outputPrice);
}

export function validSelection(routes: DispatchRoute[], chosen: (DispatchRoute | undefined)[]): chosen is DispatchRoute[] {
  return chosen.length > 0 && chosen.length <= routeLimit &&
    new Set(chosen.map(route => route?.id)).size === chosen.length &&
    chosen.every(route => !!route?.id && !!pinnedRoute(routes, route));
}

export function executorReady(runtime: Runtime | undefined, executor: Executor = 'api') {
  return !!runtime?.available && (executor === 'api'
    ? runtime.dispatchAPI !== false
    : executor === 'claude' && runtime.dispatchClaude !== false && runtime.claudeAvailable === true);
}

export function executorName(executor: Executor | 'codex' | 'cli' | undefined, lang: Lang) {
  if (executor === 'cli') return 'CLI';
  if (executor === 'claude') return lang === 'zh' ? '受管 Claude Code' : 'Managed Claude Code';
  if (executor === 'codex') return lang === 'zh' ? '受管 Codex CLI' : 'Managed Codex CLI';
  return lang === 'zh' ? '直连 API' : 'Direct API';
}

type Plan = {
  executor: Executor;
  chosen: (DispatchRoute | undefined)[];
  approval?: ModelSubmission;
};
type PlanAction =
  | { type: 'executor'; executor: Executor }
  | { type: 'routes'; chosen: Plan['chosen'] }
  | { type: 'preview'; runtime: Runtime; kind: ModelSubmission['kind']; text: string }
  | { type: 'dismiss' };

// Consent belongs to the exact draft, executor and destinations shown on the sheet.
export function dispatchPlan(plan: Plan, action: PlanAction): Plan {
  switch (action.type) {
    case 'executor':
      return { executor: action.executor, chosen: [undefined] };
    case 'routes':
      return { executor: plan.executor, chosen: action.chosen };
    case 'preview':
      if (!executorReady(action.runtime, plan.executor) || !validSelection(action.runtime.routes, plan.chosen) ||
        checkInput(action.text).issue) return { ...plan, approval: undefined };
      return { ...plan, approval: {
        executor: plan.executor, kind: action.kind, text: action.text, routes: plan.chosen.map(route => ({ ...route })),
      } };
    case 'dismiss':
      return plan.approval ? { ...plan, approval: undefined } : plan;
  }
}


// Persist a permission switch; on failure re-read the file so the UI rolls back
// instead of showing a locally toggled state that was never saved.
export async function toggleHeadlessAccess(
  api: Pick<DispatchAPI, 'setHeadlessAccess' | 'headlessAccess'>,
  key: HeadlessControl,
  policy: HeadlessAccess,
): Promise<{ saved?: HeadlessAccess; error: boolean }> {
  try {
    if (!api.setHeadlessAccess) throw Error('unavailable');
    const saved = await api.setHeadlessAccess(key, !policy[key], policy);
    if (!saved) throw Error('invalid');
    return { saved, error: false };
  } catch {
    let saved: HeadlessAccess | undefined;
    try { saved = await api.headlessAccess?.(); } catch { /* Keep the last known state. */ }
    return { saved, error: true };
  }
}

export function canReview(task: DispatchTask) {
  return task.state === 'review' && !!task.artifact && !!task.artifactSha256;
}

export async function runOnce(api: DispatchAPI, input: Submission, active: () => boolean) {
  if (checkInput(input.text).issue) throw new Error('invalid input');
  if (!('routes' in input)) return api.run({ kind: input.kind, text: input.text, requestId: crypto.randomUUID() });
  const current = await api.status().catch(() => undefined);
  if (!current || !executorReady(current, input.executor) || !validSelection(current.routes, input.routes) || !active()) return;
  const requests = input.routes.map(route => ({
    kind: input.kind, text: input.text, requestId: crypto.randomUUID(), routeId: route.id,
    ...(input.executor === 'claude' ? { executor: 'claude' as const } : {}),
  }));
  if (requests.length === 1) return api.run(requests[0]!);
  // Even a synchronous IPC error on one route must not cancel or replay another one.
  const settled = await Promise.allSettled(requests.map(async request => api.run(request)));
  return settled.map((result, index) => ({
    route: input.routes[index]!,
    task: result.status === 'fulfilled' ? result.value : undefined,
  }));
}

const tasks: Record<string, [string, string]> = {
  prompt: ['自定义任务', 'Custom task'],
  docs: ['文档与文本', 'Docs & text'],
  frontend: ['前端与视觉 UI', 'Frontend & UI'],
  code: ['工程与修复', 'Engineering & fixes'],
  review: ['文本审阅', 'Review text'],
  vision: ['视觉读图', 'Vision'],
  count: ['非空行计数', 'Count lines'],
  json: ['规范化 JSON', 'Normalize JSON'],
  summarize: ['模型摘要', 'Summarize'],
  extract: ['信息提取', 'Extract'],
  draft: ['文本起草', 'Draft'],
  patch: ['补丁任务', 'Patch'],
  sha256: ['摘要校验', 'SHA-256'],
  'unique-lines': ['行去重', 'Unique lines'],
};
export function taskName(kind: string, lang: Lang) {
  return tasks[kind]?.[lang === 'zh' ? 0 : 1] ?? kind;
}

const states: Record<string, [string, string]> = {
  pending: ['排队中', 'Queued'],
  running: ['运行中', 'Running'],
  verifying: ['校验中', 'Verifying'],
  cancelling: ['取消中', 'Cancelling'],
  retrying: ['重试中', 'Retrying'],
  review: ['待验收', 'In review'],
  accepted: ['已通过', 'Accepted'],
  rejected: ['已驳回', 'Rejected'],
  cancelled: ['已取消', 'Cancelled'],
  failed: ['失败', 'Failed'],
  uncertain: ['结果未确认', 'Uncertain'],
};

export function taskState(task: DispatchTask) {
  return task.state === 'failed' && task.reason === 'rejected' ? 'rejected' : task.state;
}

export function stateName(task: DispatchTask, lang: Lang) {
  const state = taskState(task);
  return Object.hasOwn(states, state) ? states[state]![lang === 'zh' ? 0 : 1] : state;
}

const reasons: Record<string, [string, string]> = {
  invalid_local_input: ['检查输入格式。JSON 只能包含一个值，不能有重复键或非有限数。', 'Check the input. Use one JSON value with no duplicate keys or non-finite numbers.'],
  local_mismatch: ['本机校验结果不一致。', 'Local verification did not match.'],
  output_limit: ['结果超过输出限制。', 'Output exceeded the limit.'],
  independent_review_required: ['请对照原文验收结果。', 'Check the result against the original text before accepting.'],
  model_mismatch: ['返回的模型与指定模型不一致，请仔细核对。', 'The responding model differs from the selected model. Check the result carefully.'],
  rejected: ['验收已驳回，结果已移除。', 'The result was rejected and removed.'],
  submitted: ['任务已提交。', 'Task submitted.'],
  reserved: ['已分配执行资源。', 'Execution slot reserved.'],
  pool_busy: ['当前资源繁忙。', 'The execution pool is busy.'],
  pool_cooldown: ['正在等待资源恢复。', 'Waiting for the execution pool to recover.'],
  route_cooldown: ['正在等待路由恢复。', 'Waiting for the route to recover.'],
  redirect: ['上游返回重定向，已停止请求。', 'The upstream returned a redirect. The request stopped.'],
  http_error: ['请求未通过。请在「请求与用量」检查状态码、可见输出和计量，再决定是否重试。',
    'Check the status, visible output and usage in Requests before trying again.'],
  auth_error: ['供应商鉴权失败，请检查密钥。', 'Provider authentication failed. Check the key.'],
  rate_limited: ['供应商限制了请求频率。', 'The provider rate-limited this request.'],
  truncated: ['模型输出被截断。', 'Model output was truncated.'],
  content_filtered: ['供应商拦截了内容。', 'The provider filtered the content.'],
  unsupported_tool_call: ['此任务不支持工具调用。', 'This task does not support tool calls.'],
  missing_artifact: ['未收到可用结果。', 'No usable result was returned.'],
  timeout: ['请求超时。', 'Request timed out.'],
  network_error: ['网络连接中断。', 'Network connection lost.'],
  receipt_lost: ['未收到执行回执。', 'Execution receipt missing.'],
  invalid_response: ['无法解析上游响应。', 'Could not parse the upstream response.'],
  response_too_large: ['上游响应过大。', 'The upstream response was too large.'],
  execution_error: ['执行时遇到错误。', 'Execution error.'],
};

export function reasonText(task: DispatchTask, lang: Lang) {
  const reason = task.reason;
  if (!reason || reason === 'verified' || reason === 'approved') return;
  return Object.hasOwn(reasons, reason) ? reasons[reason]![lang === 'zh' ? 0 : 1] : reason;
}
