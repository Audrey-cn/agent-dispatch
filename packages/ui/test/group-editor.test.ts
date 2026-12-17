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
  expect(vision).toEqual({ id: role.id, target, kind: 'vision', visionMode: 'relay', visionScope: 'latest' });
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
  expect(legacy).toContain('由视觉模型直接回答 · 历史含图即触发');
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

it('keeps direct answering and relay available with their separate sending scopes', () => {
  const visual = { id: 'reader', kind: 'vision' as const, target, visionScope: 'latest' as const };
  const group = (visionMode: 'route' | 'relay'): Slot => ({
    ...slot, synergy: { enabled: true, auxiliaryRoles: [{ ...visual, visionMode }] },
  });
  const direct = view(group('route'));
  const relay = view(group('relay'));
  expect(direct).toContain('value="route" selected');
  expect(direct).toContain('视觉模型接手整轮，可收到会话历史和工具定义。');
  expect(relay).toContain('value="relay" selected');
  expect(relay).toContain('识图后交给主模型 · 仅当前含图轮次');
  expect(relay).not.toMatch(/<details[^>]*open[^>]*data-vision-group-advanced/);
  expect(relay).toContain('代读失败时停止请求。');
  expect(relay).toContain('含图请求优先匹配可用的视觉分工。');
});

it('keeps tool result handoff opt-in and explains its context cost on existing groups', () => {
  const initial = view(null);
  expect(initial).not.toContain('data-role-kind="executor"');
  const configured = view({ ...slot, synergy: { enabled: true, auxiliaryRoles: [
    { id: 'tools', kind: 'executor', target },
  ] } });
  expect(configured).toContain('<optgroup label="高级"><option value="executor" selected');
  expect(configured).toContain('重新发送上下文');
  expect(configured).toContain('Token');
});
