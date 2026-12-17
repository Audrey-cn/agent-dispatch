import { createElement as h, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { desktopAdapters } from '../../core/src/config/agent-desktops';
import { DispatchAdminClient, type AgentInfo, type Routes, type Slot } from '../src/api/client';
import { I18nContext, type Lang } from '../src/i18n';
import { ClientAccess } from '../src/components/ClientAccess';
import { QoderSetup } from '../src/components/QoderSetup';
import { brand } from '../src/components/AgentPoster';
import { batchTargets } from '../src/components/AgentAccess';

const root = 'http://127.0.0.1:22345';
const slot: Slot = {
  slotId: 'chat', displayName: 'Daily chat', maxTokens: 4096, maxOutputTokens: 512, supportsImages: false,
  targets: [{ upstreamId: 'private-provider', model: 'private-model' }],
};
const routes: Routes = { version: 1, defaultSlotId: 'chat', slots: [
  slot, { ...slot, slotId: 'team', kind: 'orchestrator', displayName: 'My team', supportsImages: true,
    effortVariants: [{ effort: 'low' }, { effort: 'high', label: 'Review' }, { effort: 'max' }] },
  { ...slot, slotId: 'team@effort-low', displayName: 'Shadowed' },
] };
const agents: AgentInfo[] = desktopAdapters.filter(a => a.id.startsWith('qoder'))
  .map(({ id, kind, name, files, hint }) => ({ id, kind, name, files, hint, actions: [], detected: true, state: 'assisted' }));
const render = (node: ReactNode, lang: Lang) => renderToStaticMarkup(h(I18nContext.Provider, { value: lang }, node));

it.each(['zh', 'en'] as const)('offers separate grants, native configuration and undo for all Qoder editions (%s)', lang => {
  const client = new DispatchAdminClient({ baseUrl: root, adminToken: 'do-not-show', mode: 'deck', port: 22345 });
  const issue = vi.spyOn(client, 'createCatalogKey');
  expect(new Set(agents.map(a => a.name)).size).toBe(4);
  expect(batchTargets(agents, 'takeover')).toEqual([]);
  expect(batchTargets(agents, 'restore')).toEqual([]);
  for (const qoder of agents) {
    const setup = { qoder, mode: 'create' as const, started: Date.now() };
    const html = render(h(ClientAccess, { client, routes, root, setup, setSetup: vi.fn(), manual: vi.fn() }), lang);
    expect(brand(qoder.id)).toBe('qoder');
    expect(html).toContain('data-qoder="' + qoder.id + '"');
    expect(html).toContain(root + '/v1/chat/completions');
    expect(html).toContain('OpenAI Compatible · Responses API');
    expect(html).toContain('Anthropic Compatible · Messages API');
    expect(html).toContain('data-qoder-keys');
    expect(html).toContain('data-qoder-restore');
    expect(html).not.toMatch(/do-not-show|CC Switch|mrg_|private-provider|private-model|Shadowed|team@effort-low/);
    expect(html.match(/data-qoder-model=/g)).toHaveLength(3);
    expect(html).toContain('data-qoder-copy="id-team@effort-high"');
    expect(html).toContain('data-qoder-copy="name-team@effort-high"');
    expect(html).toContain('My team (Review)');
    expect(html).toContain('My team (Max)');
    if (qoder.kind === 'desktop') {
      expect(html).toContain('value="' + qoder.name + '"');
      expect(html).toContain('data-key-scope');
      expect(html).toContain('value="all" selected');
      expect(html).toContain('value="selected"');
      expect(html).toContain(lang === 'zh' ? '添加 Model ID' : 'Add Model ID');
      expect(html).toContain('4096');
      expect(html).toContain('512');
      expect(html).not.toMatch(/data-qoder-local|\/model → Custom/);
    } else {
      expect(html).toContain('/model → Custom');
      expect(html).toContain('data-qoder-local');
      expect(html).toContain(lang === 'zh' ? '按 d 删除' : 'press d to delete');
      expect(html).not.toContain('data-key-scope');
    }
  }
  expect(issue).not.toHaveBeenCalled();
});

it('filters model IDs and display names by the verified grant, including an empty result', () => {
  const agent = agents.find(a => a.kind === 'desktop')!;
  const show = (...ids: string[]) => render(h(QoderSetup, {
    agent, root, routes, allowed: new Set(ids), copied: '', copy: vi.fn(),
  }), 'en');
  expect(show()).not.toContain('data-qoder-model');
  const restricted = show('team@effort-high', 'team@effort-low', 'no-longer-exists');
  expect(restricted.match(/data-qoder-model=/g)).toHaveLength(1);
  expect(restricted).toContain('My team (Review)');
  expect(restricted).not.toMatch(/Daily chat|My team \(Max\)|Shadowed|no-longer-exists/);
});
