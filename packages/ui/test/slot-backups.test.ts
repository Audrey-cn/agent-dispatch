import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { Routes, Slot, Upstream } from '../src/api/client';
import { SlotBackups } from '../src/components/SlotBackups';
import { I18nContext } from '../src/i18n';

const primary = { upstreamId: 'available', model: 'primary-model' };
const slot: Slot = {
  slotId: 'fixture', displayName: 'Fixture', targets: [primary],
  maxTokens: 65_536, maxOutputTokens: 8192, supportsImages: false,
};
function provider(id: string, enabled: boolean): Upstream {
  return {
    id, name: id, enabled, hasApiKey: true, apiKeyMasked: 'fixture',
    protocol: 'openai', baseUrl: 'http://127.0.0.1:12345/v1',
    sanitizer: {} as Upstream['sanitizer'], enabledModels: ['primary-model', 'other-model'],
  };
}
const upstreams = [provider('unavailable', false), provider('available', true)];
const routes: Routes = { version: 1, slots: [slot], defaultSlotId: slot.slotId };

function view(props: Partial<Parameters<typeof SlotBackups>[0]> = {}) {
  return renderToStaticMarkup(h(I18nContext.Provider, { value: 'en' }, h(SlotBackups, {
    slot, routes, upstreams, onChange: vi.fn(), ...props,
  })));
}

it('keeps backups collapsed by default and opens them from the card shortcut', () => {
  expect(view()).not.toMatch(/<details[^>]*data-slot-backups[^>]*\sopen/);
  const focused = view({ initialFocus: true });
  expect(focused).toMatch(/<details[^>]*data-slot-backups[^>]*\sopen/);
  expect(focused).toMatch(/<summary[^>]*data-initial-focus/);
  expect(focused).toContain('Image relay is configured separately.');
});

it('retains an unavailable saved backup for replacement or deletion', () => {
  const backup = { upstreamId: 'unavailable', model: 'saved-model', maxOutputTokensCap: 1000 };
  const html = view({ slot: { ...slot, targets: [primary, backup] } });
  expect(html).toMatch(/<option[^>]*value="unavailable"[^>]*disabled|<option[^>]*disabled[^>]*value="unavailable"/);
  expect(html).toContain('saved-model');
  expect(html).toContain('aria-label="Remove target 1"');
  expect(html).toMatch(/data-add-backup[^>]*>/);
  expect(view({ upstreams: [upstreams[0]!] })).toMatch(/data-add-backup[^>]*disabled/);
});
