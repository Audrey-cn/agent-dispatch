import { createElement as h, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { DispatchRoute, DispatchTask } from '../src/api/client';
import { checkInput, textLimit, type ModelSubmission } from '../src/dispatch';
import { I18nContext, type Lang } from '../src/i18n';
import { BriefTools, composeBrief, readMaterial, type Brief } from '../src/components/DispatchBrief';
import { CheckBadge, CheckEditor, checkResult, compileCheck } from '../src/components/DispatchChecks';
import { fetchComparison } from '../src/components/DispatchCompare';
import { DispatchResult, SummaryApproval } from '../src/components/DispatchDeck';

const screen = (content: ReactNode, lang: Lang) => renderToStaticMarkup(h(I18nContext.Provider, { value: lang }, content));
const brief: Brief = { goal: 'Extract a list', constraints: '', format: 'JSON', criteria: 'No missing rows', material: '  a\nb\n' };
const task: DispatchTask = { id: 'one', kind: 'prompt', createdAt: 1, state: 'review', artifact: '{"ok":true}', artifactSha256: 'a'.repeat(64) };
const route: DispatchRoute = { id: 'route-redacted', model: 'm', slot: 'a', provider: 'Service',
  poolId: 'internal-id-only', inputPrice: 2, outputPrice: 4 };
const input: ModelSubmission = { text: 'Only this user-provided text', routes: [route, { ...route, id: 'other', slot: 'b' }], kind: 'prompt' };

it('compiles only non-empty brief fields, preserves source whitespace and counts the complete UTF-8 payload', () => {
  const text = composeBrief(brief, 'en');
  expect(text).toBe('## Goal\nExtract a list\n\n## Deliverable\nJSON\n\n## Acceptance criteria\nNo missing rows\n\n## Source material\n  a\nb\n');
  expect(composeBrief({ goal: '  x\n', material: '', format: '', criteria: '', constraints: '   ' }, 'zh')).toBe('  x\n');
  expect(checkInput(composeBrief({ ...brief, material: '界'.repeat(Math.floor(textLimit / 3)) }, 'zh')).issue).toBe('size');
});

it('reads only UTF-8 text, checks size before reading and rejects binary data without truncation', async () => {
  const file = (text: string) => new Blob([text]);
  expect(await readMaterial(file('一\n二\n'))).toBe('一\n二\n');
  for (const bad of [file('a\0b'), file('  '), file('a\u0002'), new Blob([new Uint8Array([0xc0,0xaf])])])
    await expect(readMaterial(bad)).rejects.toThrow();
  const large = { size: textLimit + 1, arrayBuffer: vi.fn() };
  await expect(readMaterial(large)).rejects.toThrow();
  expect(large.arrayBuffer).not.toHaveBeenCalled();
});

it('retains exact JSON scalar types, array order and object scope, ignoring only whitespace and member order', () => {
  const check = compileCheck({ mode: 'json', value: '{"b":[true,"value:1"],"a":[null,-2]}' })!;
  const compare = (artifact: string) => checkResult({ ...task, artifact }, check);
  expect(compare('{ "a": [null, -2],"b": [ true, "value:1" ] }')).toBe('match');
  expect(compare('{"a":[null,-2],"b":[1,"value:1"]}')).toBe('different');
  expect(compare('{"a":[-2,null],"b":[true,"value:1"]}')).toBe('different');
  expect(compare('{"a":[null,-2],"b":[true,"value:1"],"c":0}')).toBe('different');
  expect(compare('{"b":[true,"value:1"]}')).toBe('different');
  expect(compare('{"b":[true,"value:1"],"a":false,"a":[null,-2]}')).toBe('invalid');
  const scalar = compileCheck({ mode: 'json', value: 'true' })!;
  expect(checkResult({ ...task, artifact: '1' }, scalar)).toBe('different');
  expect(checkResult({ ...task, artifact: 'true' }, scalar)).toBe('match');
});

it('rejects ambiguous JSON, including escaped duplicate keys, unsafe integers and deeply nested input', () => {
  for (const value of ['{"k":2,"\\u006b":1}', '{"x":1.0}', '9007199254740993', '1e5', '"\\ud800"', '[true,]',
    '/**/{}', 'false null', ' '.repeat(textLimit) + '0', '['.repeat(66) + '0' + ']'.repeat(66)]) {
    expect(compileCheck({ mode: 'json', value })).toBeUndefined();
  }
  const text = JSON.stringify({ 'a:b': ['"a:b"', 'b:c', '1.02e3', '\\', '😀'], constructor: false });
  expect(checkResult({ ...task, artifact: text }, compileCheck({ mode: 'json', value: text })!)).toBe('match');
});

it('compares the verified artifact digest and never treats a missing artifact or digest as success', () => {
  const check = compileCheck({ mode: 'sha256', value: ' ' + 'A'.repeat(64) + '\n' })!;
  expect(compileCheck({ mode: 'sha256', value: 'a'.repeat(63) })).toBeUndefined();
  expect(compileCheck({ mode: 'sha256', value: 'g'.repeat(64) })).toBeUndefined();
  expect(checkResult(task, check)).toBe('match');
  expect(checkResult({ ...task, artifactSha256: 'b'.repeat(64) }, check)).toBe('different');
  expect(checkResult({ ...task, artifactSha256: undefined }, check)).toBe('missing');
  expect(checkResult({ ...task, artifact: undefined }, check)).toBe('missing');
});

it('only reads the current batch, tolerates missing receipts and rejects an unrelated task ID', async () => {
  const get = vi.fn(async (id: string) => { if (id === 'lost') throw Error('unknown'); return task; });
  const rows = [task.id, 'lost', undefined].map(id => ({ route, id }));
  expect(await fetchComparison({ get }, rows)).toEqual([task, undefined, undefined]);
  expect(get.mock.calls).toEqual([[task.id], ['lost']]);
  expect(await fetchComparison({ get }, [{ route, id: 'wrong' }])).toEqual([undefined]);
});

it.each(['zh', 'en'] as const)('shows optional brief tools, redacted groups, local checks and explicit manual decisions in %s', lang => {
  const zh = lang === 'zh';
  const props = { text: '', disabled: false, change: vi.fn() };
  const tools = screen(h(BriefTools, { ...props, kind: 'prompt' }), lang);
  expect(tools).toContain('data-dispatch="brief"');
  expect(tools).toContain('data-dispatch="expand"');
  for (const kind of ['json', 'count', 'summarize', 'review'] as const) {
    expect(screen(h(BriefTools, { ...props, kind }), lang)).not.toContain('data-dispatch="brief"');
  }
  const reference = { mode: 'json' as const, value: '{"secret":"local-reference"}' };
  const check = compileCheck(reference)!;
  expect(screen(h(CheckEditor, { reference, disabled: false, valid: true, change: vi.fn() }), lang))
    .toContain(zh ? '不外发' : 'stays out of requests');
  const confirm = vi.fn();
  const preview = screen(h(SummaryApproval, { input, confirm, cancel: vi.fn(), checkMode: check.mode }), lang);
  for (const text of [input.text, '90', '1,024', zh ? '参考成本' : 'Cost estimate', zh ? '供应商分组' : 'Provider group',
    zh ? '参考值不随正文发送' : 'reference is not sent']) expect(preview).toContain(text);
  for (const text of ['local-reference', 'internal-id-only', route.id]) expect(preview).not.toContain(text);
  expect(screen(h(CheckBadge, { task, check }), lang)).toContain('data-check="different"');
  const review = vi.fn();
  const display = screen(h(DispatchResult, { task, check, available: true, review }), lang);
  expect(display).toContain('data-dispatch="accept"');
  expect(display).toContain('data-dispatch="reject"');
  expect(display).not.toContain('local-reference');
  expect(review).not.toHaveBeenCalled();
  expect(confirm).not.toHaveBeenCalled();
});
