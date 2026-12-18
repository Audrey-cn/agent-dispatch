import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { RecordEntry, Slot, Upstream } from '../src/api/client';
import { RouteWorkbench } from '../src/components/RouteWorkbench';
import { I18nContext } from '../src/i18n';

const slot: Slot = {
  slotId: 'main',
  displayName: 'Main',
  maxTokens: 65536,
  maxOutputTokens: 8192,
  supportsImages: true,
  targets: [{ upstreamId: 'a', model: '' }, { upstreamId: 'b', model: 'backup' }],
};

function view(selected: Slot, upstreams: Upstream[] = [], records: RecordEntry[] = []) {
  const noop = vi.fn();
  const markup = h(RouteWorkbench, {
    routes: { version: 1, defaultSlotId: selected.slotId, slots: [selected] },
    create: noop, upstreams, records, testing: false, selectedSlot: selected.slotId,
    selectSlot: noop, inspect: noop, edit: noop, remove: noop, reorder: noop, run: noop,
    choose: noop, setDefault: noop, probeGroup: noop,
  });
  return renderToStaticMarkup(h(I18nContext.Provider, { value: 'en' }, markup));
}

it('keeps reordering and destructive controls out of the initial slot view', () => {
  const html = view(slot);
  expect(html).toContain('class="sort-list" aria-pressed="false"');
  expect(html).toContain('aria-label="More slot actions" aria-expanded="false"');
  expect(html).not.toMatch(/draggable="true"|class="action-pop"|class="gripper"/);
  expect(html).not.toContain('b · backup');
  expect(html).not.toMatch(/data-edit-backup|data-edit-image/);
  expect(view({ ...slot, kind: 'orchestrator' })).toContain('b · backup');
});

it('matches provider defaults in both the selected route and its recent requests', () => {
  const upstream = { id: 'a', name: 'Alpha', defaultModel: 'model-a', enabled: true } as Upstream;
  const record = {
    timestamp: new Date().toISOString(), slotId: 'main', upstreamId: 'a',
    targetModel: 'model-a', statusCode: 200, ttfbMs: 123,
  } as RecordEntry;
  const html = view(slot, [upstream], [record]);
  expect(html).toContain('Alpha · model-a');
  expect(html).toContain('123 ms');
  expect(html).toContain('HTTP 200');
  expect(html).toContain('test-route" aria-describedby="route-probe-notice"');
  expect(html).toContain('one synthetic test image');
  expect(html).toContain('Charges may apply');
  expect(html).not.toContain('test-group');
});

it('keeps an incomplete slot editable without offering a live route test', () => {
  const html = view({ ...slot, displayName: '', targets: [] });
  expect(html).toContain('aria-label="main"');
  expect(html).toContain('edit-route');
  expect(html).toContain('Provider unavailable');
  expect(html).toContain('test-route" disabled');
  expect(html).not.toMatch(/undefined|Invalid Date/);
});

it('keeps the latest request warning visible on the model card even with HTTP 200', () => {
  const provider = { id:'a', name:'Alpha', defaultModel:'model-a', enabled:true } as Upstream;
  const record = {
    timestamp:new Date().toISOString(), slotId:'main', upstreamId:'a',
    targetModel:'model-a', statusCode:200, responseState:'tool',
    sanitizations:[{ rule:'tool_arguments_missing', detail:'Incomplete tool call' }],
  } as RecordEntry;
  const html = view(slot, [provider], [record]);
  expect(html).toContain('Invalid tool arguments');
  expect(html).toContain('class="warning">HTTP 200');
});
