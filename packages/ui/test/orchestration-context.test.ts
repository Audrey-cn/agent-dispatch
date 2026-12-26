import { expect, it } from 'vitest';
import type { Slot, Routes } from '../src/api/client';
import { parseTokenShorthand, applyContextWindow, groupContext, resolveEditedSlotId, saveGroupDraft, uniqueSlotId } from '../src/orchestration';
import { expandSlotToAntigravityModels } from '../../core/src/sanitizer/effort';

const group: Slot = {
  kind: 'orchestrator',
  slotId: 'group',
  displayName: 'Group',
  maxTokens: 65536,
  maxOutputTokens: 8192,
  supportsImages: true,
  targets: [{ upstreamId: 'primary', model: 'deepseek-flash' }],
  synergy: {
    enabled: true,
    auxiliaryRoles: [
      { id: 'exec', kind: 'executor', target: { upstreamId: 'helper', model: 'mimo-v2.6-pro' } },
    ],
  },
};
const routes: Routes = { version: 1, defaultSlotId: 'group', slots: [group] };

it('uses the shared model window for both new and legacy groups without raising the output cap', () => {
  for (const origin of ['', 'group']) {
    const input = origin ? routes : { ...routes, slots: [], defaultSlotId: '' };
    const saved = saveGroupDraft(input, origin, group).slots[0]!;
    expect(expandSlotToAntigravityModels(saved)[0]).toMatchObject({
      maxTokens: 1000000,
      maxOutputTokens: 8192,
    });
    expect(saved.targets).toEqual(group.targets);
    expect(saved.synergy).toEqual(group.synergy);
  }
  expect(group.maxTokens).toBe(65536);
});

it('recomputes on member changes and respects smaller fallback and legacy auxiliary models', () => {
  const saved = saveGroupDraft(routes, 'group', group).slots[0]!;
  const small = { upstreamId: 'short', model: 'deepseek-chat' };
  const edited = { ...saved, targets: [...saved.targets, small] };
  expect(saveGroupDraft(routes, 'group', edited).slots[0]?.maxTokens).toBe(131072);
  expect(groupContext({ ...saved, synergy: { enabled: true, executorTarget: small } })).toBe(131072);
  expect(groupContext({ ...saved, targets: [{ ...small, model: 'unknown-local-model' }] })).toBe(65536);
});

it('preserves custom context limits, including an explicit 64K override', () => {
  for (const slot of [
    { ...group, maxTokens: 98304 },
    { ...group, autoContext: false },
  ]) {
    expect(saveGroupDraft(routes, 'group', slot).slots[0]?.maxTokens).toBe(slot.maxTokens);
  }
});

it('matches short model names only at boundaries', () => {
  const windowFor = (model: string) =>
    groupContext({ ...group, targets: [{ upstreamId: 'primary', model }] });
  expect(windowFor('foo3-private')).toBe(65536);
  expect(windowFor('provider/o3-mini')).toBe(400000);
});

it('auto-clamps maxOutputTokens when lowering a slot for non-standard relay context limits', () => {
  const large: Slot = {
    slotId: 'relay-neon',
    displayName: 'Relay Neon',
    maxTokens: 1_048_576,
    maxOutputTokens: 65_536,
    supportsImages: true,
    targets: [{ upstreamId: 'relay', model: 'gemini-4-neon' }],
  };
  const capped = applyContextWindow(large, 90_000);
  expect(capped.maxTokens).toBe(90_000);
  expect(capped.maxOutputTokens).toBe(45_000);
  // language_server invariant holds without inflating maxTokens back up.
  expect(expandSlotToAntigravityModels(capped)[0]).toMatchObject({
    maxTokens: 90_000,
    maxOutputTokens: 45_000,
  });
  // Does not raise an already-smaller maxOutputTokens.
  const smallOut = applyContextWindow({ ...large, maxOutputTokens: 16_384 }, 90_000);
  expect(smallOut.maxOutputTokens).toBe(16_384);
});

it('syncs single-slot IDs when changing target model while preserving IDs for non-model edits', () => {
  const slots = [
    { slotId: 'gemini-4-hydrogen' },
    { slotId: 'hy4flash-free' },
    { slotId: 'deepseek-v4-1-flash' },
  ];

  // New slot generates a unique slug and suffixes on collision.
  expect(uniqueSlotId('hy4flash-free', slots)).toBe('hy4flash-free-2');
  expect(uniqueSlotId('hy4flash-free', slots, 'hy4flash-free')).toBe('hy4flash-free');

  // Editing an existing slot without changing the target model preserves origin slotId.
  expect(
    resolveEditedSlotId({
      origin: 'gemini-4-hydrogen',
      draftSlotId: 'gemini-4-hydrogen',
      slotIdTouched: false,
      initialModel: 'gemini-4-hydrogen',
      nextModel: 'gemini-4-hydrogen',
      slots,
    }),
  ).toBe('gemini-4-hydrogen');

  // Editing an existing slot to a different target model syncs slotId away from reserved IDs.
  expect(
    resolveEditedSlotId({
      origin: 'gemini-4-hydrogen',
      draftSlotId: 'gemini-4-hydrogen',
      slotIdTouched: false,
      initialModel: 'gemini-4-hydrogen',
      nextModel: 'hy4flash-free',
      slots: [{ slotId: 'gemini-4-hydrogen' }],
    }),
  ).toBe('hy4flash-free');

  // Collision on rename gets suffixed cleanly.
  expect(
    resolveEditedSlotId({
      origin: 'gemini-4-hydrogen',
      draftSlotId: 'gemini-4-hydrogen',
      slotIdTouched: false,
      initialModel: 'gemini-4-hydrogen',
      nextModel: 'hy4flash-free',
      slots,
    }),
  ).toBe('hy4flash-free-2');

  // Manual override in Advanced Settings (e.g. "保留原 ID" or custom alias) always wins.
  expect(
    resolveEditedSlotId({
      origin: 'gemini-4-hydrogen',
      draftSlotId: '  custom-alias  ',
      slotIdTouched: true,
      initialModel: 'gemini-4-hydrogen',
      nextModel: 'hy4flash-free',
      slots,
    }),
  ).toBe('custom-alias');
});

it('parses binary windows and decimal token shorthand', () => {
  for (const size of [4, 8, 16, 32, 64, 128, 256, 512]) {
    expect(parseTokenShorthand(size + 'K')).toBe(size * 1024);
  }
  for (const raw of ['1m', '1M', '1_000_000', ' 1,000,000 ']) expect(parseTokenShorthand(raw)).toBe(1_000_000);
  expect(parseTokenShorthand('90k')).toBe(90000);
  expect(parseTokenShorthand('200k')).toBe(200000);
  expect(parseTokenShorthand('90000')).toBe(90000);
  expect(parseTokenShorthand('1.5m')).toBe(1500000);
  for (const raw of ['', '0', '-1', '1.2', '1e3', '1kk', '999999999999999999']) {
    expect(parseTokenShorthand(raw)).toBeUndefined();
  }
});
