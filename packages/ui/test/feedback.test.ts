import { expect, it } from 'vitest';
import { adminFailure, failureHint, nextFailure } from '../src/feedback';
import type { RecordEntry } from '../src/api/client';
const denied = { slotId: 'chat', targetModel: 'model', upstreamId: 'a', statusCode: 403 } as RecordEntry;
it('resolves an alert only after a successful call to the affected target', () => {
  expect(nextFailure(null, denied)).toBe(denied);
  const success = { ...denied, statusCode: 200 };
  for (const changed of [
    { upstreamId: 'b' },
    { slotId: 'other' },
    { targetModel: 'new' },
    { statusCode: 499 },
  ])
    expect(nextFailure(denied, { ...success, ...changed })).toBe(denied);
  expect(nextFailure(denied, success)).toBeNull();
});
it.each([401, 402, 403, 413, 429, 503])('offers localized follow-up actions for HTTP %i', (code) => {
  expect(failureHint(code, 'en')).not.toMatch(/[一-龥]/);
  expect(failureHint(code, 'zh')).toMatch(/[一-龥]/);
  expect(adminFailure(code, 'en')).toContain(String(code));
});

import { addRestartReason, requestNotice } from '../src/feedback';
it('keeps a single reason per affected setting and removes superseded changes', () => {
  expect(addRestartReason(['routes', 'mcp'], 'routes')).toEqual(['routes', 'mcp']);
  expect(addRestartReason(['routes', 'mcp'], 'restore')).toEqual(['restore']);
  expect(addRestartReason(['restore', 'mcp'], 'apply')).toEqual(['apply', 'mcp']);
});
it('reports one result for an event with multiple guard markers', () => {
  const combined = {
    ...denied,
    sanitizations: [{ rule: 'image_sidecar_unconfigured' }, { rule: 'thinking_runaway_rescued' }],
  } as RecordEntry;
  expect(requestNotice(combined)).toBe('failure');
  expect(requestNotice({ ...combined, statusCode: 200 })).toBe('image');
  expect(requestNotice({ ...combined, statusCode: 499 })).toBe('none');
});

import { continuationReason } from '../src/feedback';
it('distinguishes threshold, budget and repetition in current and historical records', () => {
  expect(continuationReason('Intercepted runaway thinking (thought_limit, 28002 chars)', 'zh')).toBe('达到思考字符上限');
  expect(continuationReason('Continuation requested (max_tokens, 65 chars)', 'zh')).toContain('输出额度');
  expect(continuationReason('repetition_loop', 'en')).toContain('Repeated reasoning');
  expect(continuationReason('thought_limit', 'en')).not.toContain('Repeated');
});

import { continuationSummary } from '../src/feedback';
import type { ContinuationTrace } from '../src/api/client';
it('keeps automatic results quiet while incomplete work needs attention', () => {
  const trace: ContinuationTrace = {trigger:'max_tokens', action:'limited', outcome:'answer', elapsedMs:123, extra:1, usageComplete:false, chars:704, tools:0};
  const record = (outcome:ContinuationTrace['outcome']):RecordEntry => ({...denied, statusCode:200,
    sanitizations:[{rule:'thinking_runaway_rescued',detail:'',continuation:{...trace,outcome}}]});
  for (const value of ['answer','tool','cancelled'] as const) expect(requestNotice(record(value))).toBe('none');
  expect(requestNotice(record('incomplete'))).toBe('thought');
  expect(requestNotice({...record('failed'),statusCode:504})).toBe('failure');
  expect(continuationSummary(trace,'zh')).toMatch(/正确性未核验.*用量不完整/);
  expect(continuationSummary({...trace,outcome:'tool'},'en')).toMatch(/Antigravity.*Partial usage/);
  expect(continuationSummary({...trace,action:'stop',extra:0,outcome:'incomplete'},'zh')).toContain('追加 0 次');
});

it('only alerts on stalled, blocked or unconfirmed Desktop tasks', () => {
  const event = {rule:'continuation_stopped',detail:'MAX_TOKENS'};
  for (const state of ['handoff','tool','answer','blocked','stalled','unconfirmed','incomplete']) {
    const r = {statusCode:200,continuity:{state},sanitizations:[event]} as RecordEntry;
    expect(requestNotice(r)).toBe(['tool','handoff','answer'].includes(state)?'none':'thought');
  }
});

it('replaces stale pending bridge reasons when direct access has been restored', () => {
  expect(addRestartReason(['routes', 'apply'], 'direct')).toEqual(['direct']);
  expect(addRestartReason(['direct'], 'apply')).toEqual(['apply']);
});
