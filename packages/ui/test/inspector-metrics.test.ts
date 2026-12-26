import { expect, it } from 'vitest';
import { recordOutputTokPerSec, recordThinkingEffort } from '../src/components/inspector/analyze';

it('measures decode time after the first output and ignores short bursts', () => {
  const usage = { promptTokenCount: 20, candidatesTokenCount: 10, totalTokenCount: 30 };
  const record = { usage, totalMs: 800, ttfbMs: 100, firstOutputMs: 500 };
  expect(recordOutputTokPerSec(record)).toBe(33.3);
  expect(recordOutputTokPerSec({ ...record, firstOutputMs: undefined })).toBe(14.3);
  expect(recordOutputTokPerSec({ ...record, totalMs: 649 })).toBeUndefined();
  expect(recordOutputTokPerSec({ ...record, totalMs: 650 })).toBe(66.7);
  expect(recordOutputTokPerSec({ ...record, totalMs: Infinity })).toBeUndefined();
});

it('prefers mapped effort, then the slot and finally the target', () => {
  const record = { slotId: 'slot@high', targetModel: 'model@max', sanitizations: [] };
  expect(recordThinkingEffort(record)).toBe('high');
  expect(recordThinkingEffort({ ...record, slotId: 'slot' })).toBe('max');
  expect(recordThinkingEffort({ ...record, sanitizations: [
    { rule: 'thinking_effort_mapped', detail: 'Mapped effort to xhigh' },
  ] })).toBe('xhigh');
});
