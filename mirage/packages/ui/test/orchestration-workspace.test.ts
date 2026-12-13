import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { auxiliaryRoles, isGroup, saveGroupDraft } from '../src/orchestration';
import { I18nContext } from '../src/i18n';
import type { Routes, Slot } from '../src/api/client';
import OrchestratorDeck from '../src/components/OrchestratorDeck';
import { SlotTypePicker } from '../src/components/SlotTypePicker';
import { RouteWorkbench } from '../src/components/RouteWorkbench';
import SettingsDeck from '../src/components/SettingsDeck';

const primary = { upstreamId: 'provider', model: 'primary', maxOutputTokensCap: 2048 };
const backup = { upstreamId: 'backup', model: 'fallback' };
const slot: Slot = {
  slotId: 'single',
  displayName: 'Single',
  maxTokens: 8192,
  maxOutputTokens: 2048,
  supportsImages: true,
  targets: [primary, backup],
};
const legacy: Slot = {
  ...slot,
  slotId: 'group',
  displayName: 'Vision group',
  synergy: { enabled: true, visionTarget: primary, visionScope: 'latest', executorTarget: backup },
  effortVariants: [{ effort: 'high', thinkingLevel: 'high' }],
};
const routes: Routes = { version: 1, defaultSlotId: 'group', revision: 'unchanged', slots: [slot, legacy] };
const noop = () => {};
const save = async () => true;

it('hydrates legacy roles and preserves the slot order, default, metadata and backup targets on rename', () => {
  expect(isGroup(legacy)).toBe(true);
  const result = saveGroupDraft(routes, 'group', { ...legacy, slotId: 'new-id' });
  expect(result.revision).toBe(routes.revision);
  expect(result.defaultSlotId).toBe('new-id');
  expect(result.slots[0]).toBe(slot);
  expect(result.slots[1]).toMatchObject({
    targets: legacy.targets,
    effortVariants: legacy.effortVariants,
    synergy: {
      auxiliaryRoles: [
        { kind: 'vision', target: primary, visionScope: 'latest' },
        { kind: 'executor', target: backup },
      ],
    },
  });
  expect(legacy.synergy?.auxiliaryRoles).toBeUndefined();
});
it('does not resurrect intentionally removed legacy roles or overwrite the default when creating a group', () => {
  const draft = { ...legacy, slotId: 'other', synergy: { ...legacy.synergy!, auxiliaryRoles: [] } };
  expect(auxiliaryRoles(draft)).toEqual([]);
  const result = saveGroupDraft(routes, '', draft);
  expect(result.defaultSlotId).toBe('group');
  expect(result.slots[2]?.synergy?.auxiliaryRoles).toEqual([]);
});
it.each(['zh', 'en'] as const)('keeps the complete orchestration editor in %s', (lang) => {
  const initial: Slot = {
    ...legacy,
    synergy: {
      enabled: true,
      auxiliaryRoles: [
        { id: 'v', kind: 'vision', target: primary, visionScope: 'latest', visionMode: 'relay' },
        { id: 'e', kind: 'executor', target: backup },
        { id: 'f', kind: 'frontend', target: backup, matchKeywords: ['css', 'layout'] },
        { id: 'c', kind: 'custom', target: backup, matchKeywords: ['diagram'] },
      ],
    },
  };
  const html = renderToStaticMarkup(
    h(
      I18nContext.Provider,
      { value: lang },
      h(OrchestratorDeck, { initial, routes, upstreams: [], save, close: noop, selected: noop }),
    ),
  );
  for (const key of ['executor', 'vision', 'frontend', 'custom'])
    expect(html).toContain('data-kind="' + key + '"');
  expect(html.match(/data-role-kind=/g)).toHaveLength(4);
  expect(html).toContain('data-add="auxiliary"');
  expect(html).toContain(lang === 'zh' ? '辅助模型' : 'Auxiliary models');
  expect(html).toContain('data-role-label');
  expect(html).not.toContain('type-picker');
  for (const key of ['low', 'medium', 'high', 'max']) expect(html).toContain('data-effort="' + key + '"');
  expect(html).toContain('auto-effort');
  expect(html).toContain('value="relay" selected');
  expect(html).toContain('value="latest" selected');
  expect(html).toContain('css, layout');
  expect(html).toContain('diagram');
});
it('lists groups and single models together and keeps both probes on groups', () => {
  const html = renderToStaticMarkup(
    h(RouteWorkbench, {
      routes,
      upstreams: [],
      records: [],
      create: noop, edit: noop,
      remove: noop,
      reorder: noop,
      run: noop,
      setDefault: noop,
      choose: async () => {},
      testing: false,
      inspect: noop,
      selectedSlot: 'group',
      selectSlot: noop,
      probeGroup: noop,
    }),
  );
  expect(html).toContain('data-slot="single"');
  expect(html).toContain('group-badge');
  expect(html).toContain('data-slot-icon="single"');
  expect(html).toContain('data-slot-icon="group"');
  expect(html.indexOf('new-route')).toBeGreaterThan(html.indexOf('data-slot="group"'));
  expect(html).toContain('data-slot="group"');
  expect(html).toContain('test-group');
  expect(html).toContain('test-route');
  expect(html).not.toContain('lucide-chevron-right');
  expect(html).not.toContain('work-note');
});
it('keeps desktop-only controls out of web settings and preserves the privacy notice', () => {
  const html = renderToStaticMarkup(
    h(SettingsDeck, {
      status: null,
      takeover: null,
      preview: null,
      hasUpdate: true,
      onSkip: noop,
      onUpdateViewed: noop,
      onHandled: noop,
      onOpenWelcome: noop,
      connectionBar: null,
      onPreviewSource: async () => ({ before: {}, after: {} }),
      onRestore: async () => {},
      onImportBundle: async () => {},
      onExportBundle: async () => {},
      software: {
        phase: 'idle',
        update: undefined,
        busyUpdate: false,
        canInstall: false,
        failure: '',
        checkUpdate: async () => {},
        getUpdate: async () => {},
      },
    }),
  );
  for (const id of ['home', 'backups', 'privacy', 'connection']) expect(html).toContain('data-section="' + id + '"');
  expect(html.match(/role="switch"/g)).toHaveLength(3);
  expect(html).not.toMatch(/data-section="about"|release-history|check-update|engine-grid|role="tablist"|class="diff"/);
  expect(html).toContain('settings-links');
});

it.each(['zh','en'] as const)('offers a separate, explained first step for new slots in %s', lang => {
  const html = renderToStaticMarkup(h(I18nContext.Provider,{value:lang},
    h(SlotTypePicker,{choose:noop, close:noop})));
  expect(html).toContain('data-type="single"');
  expect(html).toContain('data-type="group"');
  expect(html).toContain(lang === 'zh' ? '备援' : 'fallback');
  expect(html).toContain(lang === 'zh' ? '分工' : 'role');
  expect(html).not.toMatch(/<input|role="tablist"/);
});
