import { expect, it } from 'vitest';
import type { Slot, Routes } from '../src/api/client';
import { applyContextWindow, groupContext, saveGroupDraft } from '../src/orchestration';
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
