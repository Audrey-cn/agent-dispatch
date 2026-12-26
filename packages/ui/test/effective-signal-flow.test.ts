import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { EffectiveSignalFlow } from '../src/components/EffectiveSignalFlow';
import { ACCENT_OPTIONS } from '../src/useThemeLang';

const primary = { name: 'Main', enabled: true };
const slot = {
  slotId: 'chat', displayName: 'Chat', supportsImages: true,
  maxTokens: 64000, maxOutputTokens: 8000, targets: [{ upstreamId: 'a', model: 'main' }],
};
const noop = () => {};
const render = (props: Partial<React.ComponentProps<typeof EffectiveSignalFlow>>) =>
  renderToStaticMarkup(createElement(EffectiveSignalFlow, {
    slot, primary, resolvedModel: 'main', zh: true,
    onEditPrimary: noop, onEditVision: noop, onEditStandby: noop, ...props,
  }));

it('shows native vision and inherited fallback', () => {
  const html = render({ inheritedFailureProvider: { ...primary, name: 'Global' } });
  expect(html).toContain('64K / 8K');
  expect(html).toContain('data-wire="active" data-branch="vision"');
  expect(html).toContain('data-wire="standby" data-branch="standby"');
  expect(html).toContain('继承全局兜底');
});

it('arms both relays without exposing unresolved targets', () => {
  const html = render({
    slot: { ...slot, supportsImages: false, targets: [...slot.targets, { upstreamId: 'b', model: 'backup' }] },
    readerProviderName: 'Reader',
  });
  expect(html).toContain('Reader 独立识图');
  expect(html.match(/data-wire="standby"/g)).toHaveLength(2);
  expect(html).toContain('槽位备援 ×1');
  expect(html).not.toMatch(/b · backup|全局代读|故障备援|data-edit-/);
});

it('leaves auxiliary wires off for primary-only text and formats power-of-two token ceilings cleanly', () => {
  const html = render({
    slot: { ...slot, maxTokens: 1_048_576, maxOutputTokens: 65_536, supportsImages: false, inheritFailure: false },
  });
  expect(html).toContain('1M / 64K');
  expect(html).toContain('纯文本模式');
  expect(html.match(/data-wire="off"/g)).toHaveLength(2);
  expect(html).toContain('仅主路直连');
});

it('surfaces orchestrator auxiliary models as an active synergy branch and expands to 3 branches only when group backup exists', () => {
  const groupSlot = {
    ...slot,
    slotId: 'orchestrator-mm-mimo',
    kind: 'orchestrator' as const,
    targets: [{ upstreamId: 'mm', model: 'MiniMax-M4' }],
  };
  const synergyMembers = [{
    id: 'exec-1',
    roleLabel: '执行辅助',
    model: 'mimo-v2.6-flash',
    providerName: 'MiMo Token Plan',
    triggerHint: '工具轮次分流',
    enabled: true,
  }];
  const twoBranch = render({
    slot: groupSlot,
    primary: { name: 'MiniMax Token Plan', enabled: true },
    resolvedModel: 'MiniMax-M4',
    synergyMembers,
  });
  expect(twoBranch).toContain('data-branches="2"');
  expect(twoBranch).toContain('data-signal-node="synergy"');
  expect(twoBranch).toContain('data-wire="active" data-branch="synergy"');
  expect(twoBranch).toContain('mimo-v2.6-flash');
  expect(twoBranch).toContain('MiMo Token Plan · 工具轮次分流');
  expect(twoBranch).not.toContain('data-signal-node="standby"');

  const threeBranch = render({
    slot: { ...groupSlot, targets: [...groupSlot.targets, { upstreamId: 'bk', model: 'glm-5.4' }] },
    primary: { name: 'MiniMax Token Plan', enabled: true },
    resolvedModel: 'MiniMax-M4',
    synergyMembers,
    firstBackupProvider: { name: 'GLM Coding', enabled: true },
  });
  expect(threeBranch).toContain('data-branches="3"');
  expect(threeBranch).toContain('mimo-v2.6-flash');
  expect(threeBranch).toContain('GLM Coding');
  expect(threeBranch).toContain('data-wire="standby" data-branch="standby"');
});

it('defines every accent in both themes', () => {
  expect(ACCENT_OPTIONS).toEqual(['blue', 'teal', 'amber', 'violet', 'mono']);
  const css = readFileSync(new URL('../src/tokens.css', import.meta.url), 'utf8');
  for (const id of ACCENT_OPTIONS) {
    expect(css).toContain("[data-accent='" + id + "']");
    expect(css).toContain(":root[data-theme='dark'][data-accent='" + id + "']");
  }
});
