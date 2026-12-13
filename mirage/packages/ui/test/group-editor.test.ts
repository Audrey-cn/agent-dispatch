import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { AuxiliaryRole, Routes, Slot } from '../src/api/client';
import OrchestratorDeck, { changeRoleKind, roleForSave } from '../src/components/OrchestratorDeck';
import { I18nContext } from '../src/i18n';
import { saveGroupDraft } from '../src/orchestration';

const target = { upstreamId: 'source', model: 'sample', maxOutputTokensCap: 1200 };
const role: AuxiliaryRole = { id: 'entry', target, kind: 'custom', label: '  文档校对  ', matchKeywords: ['former'] };
const slot: Slot = {
  slotId: 'group', displayName: 'Group', targets: [target], supportsImages: true,
  maxTokens: 65536, maxOutputTokens: 8192, synergy: { enabled: true, auxiliaryRoles: [role] },
};
const routes: Routes = { version: 1, slots: [slot], defaultSlotId: slot.slotId };

it('retains the destination and clears prior trigger settings when changing roles', () => {
  const vision = changeRoleKind(role, 'vision');
  expect(vision).toEqual({ id: role.id, target, kind: 'vision', visionScope: 'latest' });
  expect(roleForSave(vision, { entry: 'old' })).toEqual(vision);
  const relay = { ...vision, visionMode: 'relay' as const, visionScope: 'any' as const };
  expect(changeRoleKind(relay, 'vision')).toBe(relay);
  const executor = changeRoleKind(relay, 'executor');
  expect(executor).toEqual({ id: role.id, target, kind: 'executor' });
  expect(changeRoleKind(executor, 'custom')).toEqual({ id: role.id, target, kind: 'custom' });
});

it('saves the actual custom label and keywords and restores built-in frontend matching on clear', () => {
  const custom = roleForSave(role, { entry: ' 校对， typo, , .md  ' });
  const frontend = roleForSave({ ...role, id: 'ui', kind: 'frontend' }, { ui: ' , ' });
  const saved = saveGroupDraft(routes, slot.slotId, {
    ...slot, synergy: { enabled: true, auxiliaryRoles: [custom, frontend] },
  });
  expect(saved.slots[0]?.synergy?.auxiliaryRoles).toMatchObject([
    { kind: 'custom', label: '文档校对', matchKeywords: ['校对', 'typo', '.md'] },
    { kind: 'frontend', matchKeywords: undefined },
  ]);
  expect(role.matchKeywords).toEqual(['former']);
});

function view(initial: Slot | null) {
  const save = vi.fn(async () => true);
  const html = renderToStaticMarkup(h(I18nContext.Provider, { value: 'zh' }, h(OrchestratorDeck, {
    initial, routes, upstreams: [], save, close: vi.fn(), selected: vi.fn(), backToTypes: vi.fn(),
  })));
  expect(save).not.toHaveBeenCalled();
  return html;
}

it('starts with an explicit add action and no assigned auxiliary provider', () => {
  const html = view(null);
  expect(html).toContain('添加模型编排组');
  expect(html).toContain('data-slot-icon="group"');
  expect(html).toContain('data-back-type');
  expect(html).toContain('data-add="auxiliary"');
  expect(html).not.toMatch(/data-role-id|type-picker/);
  expect(html).toMatch(/class="group-primary".*供应商.*模型 ID/);
  expect(html).toMatch(/class="primary-button"[^>]*>添加</);
});

it('distinguishes legacy history matching from modern latest-turn matching on edit', () => {
  const legacy = view({ ...slot, synergy: { enabled: true, visionTarget: target } });
  expect(legacy).toContain('value="any" selected');
  const edited = view({ ...slot, synergy: { enabled: true, auxiliaryRoles: [
    { id: 'image', kind: 'vision', target }, role,
  ] } });
  expect(edited).not.toContain('data-back-type');
  expect(edited).toContain('value="latest" selected');
  expect(edited).toContain('data-role-label');
  expect(edited).toContain('data-role-keywords');
  expect(edited).toContain('data-role-move="up"');
  expect(edited).toMatch(/data-role-delete[^>]*aria-label=/);
});
