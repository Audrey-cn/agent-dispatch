import type { DispatchAPI, DispatchKind, DispatchRoute, DispatchTask } from './api/client';
import type { Lang } from './i18n';

export type Runtime = Awaited<ReturnType<DispatchAPI['status']>>;
export type ModelSubmission = {
  kind: Exclude<DispatchKind, 'count' | 'json'>;
  text: string;
  routes: DispatchRoute[];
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
  if (!chosen) return;
  return routes.find((route) => route.id === chosen.id && route.slot === chosen.slot &&
    route.provider === chosen.provider && route.model === chosen.model);
}

export function validSelection(routes: DispatchRoute[], chosen: (DispatchRoute | undefined)[]): chosen is DispatchRoute[] {
  return chosen.length > 0 && chosen.length <= routeLimit &&
    new Set(chosen.map(route => route?.id)).size === chosen.length &&
    chosen.every(route => !!route?.id && !!pinnedRoute(routes, route));
}

export function canReview(task: DispatchTask) {
  return task.state === 'review' && !!task.artifact && !!task.artifactSha256;
}

export async function runOnce(api: DispatchAPI, input: Submission, active: () => boolean) {
  if (checkInput(input.text).issue) throw new Error('invalid input');
  if (!('routes' in input)) return api.run({ kind: input.kind, text: input.text, requestId: crypto.randomUUID() });
  const current = await api.status().catch(() => undefined);
  if (!current?.available || !validSelection(current.routes, input.routes) || !active()) return;
  const requests = input.routes.map(route => ({
    kind: input.kind, text: input.text, requestId: crypto.randomUUID(), routeId: route.id,
  }));
  if (requests.length === 1) return api.run(requests[0]!);
  // Even a synchronous IPC error on one route must not cancel or replay another one.
  const settled = await Promise.allSettled(requests.map(async request => api.run(request)));
  return settled.map((result, index) => ({
    route: input.routes[index]!,
    task: result.status === 'fulfilled' ? result.value : undefined,
  }));
}

const tasks = {
  prompt: ['自定义任务', 'Custom task'],
  review: ['文本审阅', 'Review text'],
  count: ['非空行计数', 'Count lines'],
  json: ['规范化 JSON', 'Normalize JSON'],
  summarize: ['模型摘要', 'Summarize'],
};
export function taskName(kind: DispatchKind, lang: Lang) {
  return tasks[kind][lang === 'zh' ? 0 : 1]!;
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
  http_error: ['上游返回错误。', 'The upstream service returned an error.'],
  auth_error: ['供应商鉴权失败，请检查密钥。', 'Provider authentication failed. Check the key.'],
  rate_limited: ['供应商限制了请求频率。', 'The provider rate-limited this request.'],
  truncated: ['模型输出被截断。', 'Model output was truncated.'],
  content_filtered: ['供应商拦截了内容。', 'The provider filtered the content.'],
  unsupported_tool_call: ['摘要任务不支持工具调用。', 'Summary tasks do not support tool calls.'],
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
