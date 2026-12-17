import { afterEach, expect, it, vi } from 'vitest';
import { previousProbe, probeLabel, rememberProbe, summarizeProbe } from '../src/probe-summary';

const key = 'a'.repeat(64);
const result = { ok: true, replyPreview: 'private text', totalMs: 0, attempts: [] };
afterEach(() => { vi.unstubAllGlobals(); });

it('retains per-route statuses and timestamps without storing replies or errors', () => {
  let raw = '';
  vi.stubGlobal('localStorage', { getItem: () => raw, setItem: (_: string, text: string) => { raw = text; } });
  const item = summarizeProbe({ text: { result }, vision: { error: 'private address' } });
  rememberProbe(key, item);
  expect(previousProbe(key)).toEqual(item);
  expect(previousProbe('b'.repeat(64))).toBeUndefined();
  expect(raw).not.toContain('private');
  expect(probeLabel(item, true)).toBe('文字通过 · 识图失败');
  for (let n = 0; n < 64; n++) rememberProbe(n.toString(16).padStart(64, '0'), item);
  expect(JSON.parse(raw)).toHaveLength(64);
  expect(previousProbe(key)).toBeUndefined();
  raw = 'invalid';
  expect(previousProbe(key)).toBeUndefined();
});

it('treats empty replies, skipped and inconclusive images differently from successful checks', () => {
  const empty = { result: { ...result, replyPreview: '  ' } };
  expect(summarizeProbe({ text: empty, vision: empty })).toMatchObject({ text: 'empty', image: 'unverified' });
  const skipped = summarizeProbe({ text: { error: 'offline' }, vision: { skipped: 'text-failed' } });
  expect(probeLabel(skipped, true)).toBe('文字失败 · 图片跳过');
  expect(probeLabel({ ...skipped, text: 'ok', image: 'relay' }, true)).toBe('文字通过 · 代读通过');
  expect(() => rememberProbe(key, skipped)).not.toThrow();
});
