import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { expandSlotToAntigravityModels } from '../../core/src/sanitizer/effort';
import { I18nContext } from '../src/i18n';
import { DispatchAdminClient, type Slot } from '../src/api/client';
import { observedRequest, type ClientSetup } from '../src/components/ClientAccess';
import EcosystemDeck, {
  clientModelIds,
  CC_SWITCH_TARGETS,
  ccSwitchLink,
} from '../src/components/EcosystemDeck';

const single: Slot = {
  slotId: 'neon',
  displayName: 'neon',
  maxTokens: 8192,
  maxOutputTokens: 2048,
  supportsImages: false,
  targets: [{ upstreamId: 'provider', model: 'private-upstream-id' }],
};
const group: Slot = {
  ...single,
  slotId: 'team',
  displayName: 'My team',
  kind: 'orchestrator',
  effortVariants: [{ effort: 'low' }, { effort: 'xhigh' }, { effort: 'max', label: 'Full' }],
};

function view(slots: Slot[], lang: 'zh' | 'en' = 'zh') {
  return renderToStaticMarkup(
    h(
      I18nContext.Provider,
      { value: lang },
      h(EcosystemDeck, {
        client: new DispatchAdminClient({ baseUrl: 'http://127.0.0.1:23765', adminToken: 'fixture', port: 23765, mode: 'deck' }),
        importing: false,
        setImporting: () => {},
        status: { host: '127.0.0.1', port: 23765 },
        routes: { version: 1, defaultSlotId: slots[0]?.slotId || '', slots },
        getKey: async () => {
          throw Error('Do not read the key during rendering');
        },
        ccSwitchDetected: true,
      }),
    ),
  );
}

it.each(['zh', 'en'] as const)(
  'shows every gateway ID in route order, with no global selector (%s)',
  (lang) => {
    for (const slots of [
      [group, single],
      [single, group],
      [{ ...group, slotId: 'new', effortVariants: [] }],
      [],
    ]) {
      const markup = view(slots, lang);
      expect(markup).not.toContain('<select');
      expect(markup).not.toContain('private-upstream-id');
      expect(markup).not.toContain('deepseek-flash');
      expect(markup).not.toContain('fixture');
      expect(markup).toContain(lang === 'zh' ? '验证接入' : 'Verify access');
      expect(markup).toContain(lang === 'zh' ? '新建密钥' : 'New key');
      expect(markup.match(/eco-deeplink-btn/g)).toHaveLength(17);
      const expected = slots.flatMap(expandSlotToAntigravityModels).map((model) => model.modelId);
      expect(slots.flatMap(clientModelIds)).toEqual(expected);
      expect(Array.from(markup.matchAll(/data-model-id="([^"]+)"/g), (m) => m[1])).toEqual(expected);
      expect(markup).toContain('http://127.0.0.1:23765/v1');
      expect(markup).toContain('ANTHROPIC_AUTH_TOKEN');
      expect(markup).toContain('OPENAI_API_KEY');
    }
  },
);
it('places related clients together in the CC Switch picker', () => {
  const labels = Array.from(view([single], 'en').matchAll(/eco-deeplink-btn".*?<span>([^<]+)<\/span>/g), m => m[1]);
  for (const [first, next] of [['Claude Code', 'Claude Desktop'], ['Gemini CLI', 'Antigravity'], ['Pi / Pi Desktop', 'Oh My Pi']] as const) {
    expect(labels).toContain(first);
    expect(labels[labels.indexOf(first) + 1]).toBe(next);
  }
});

it('keeps CC Switch endpoint formats and validates all v1 import targets', () => {
  const base = 'http://127.0.0.1:23765';
  expect(CC_SWITCH_TARGETS.map((t) => t.app)).toEqual([
    'claude',
    'claude-desktop',
    'codex',
    'gemini',
    'opencode',
    'pi',
    'grokbuild',
    'hermes',
    'openclaw','mcode','kimi','dsh','omp','copilot','workbuddy','zcode','agy',
  ]);
  for (const target of CC_SWITCH_TARGETS) {
    const id = 'my-team@effort-high';
    const link = new URL(ccSwitchLink(target, base, id));
    expect(link.protocol).toBe('ccswitch:');
    expect(link.host + link.pathname).toBe('v1/import');
    const params = link.searchParams;
    expect(params.get('app')).toBe(target.app);
    expect(params.get('resource')).toBe('provider');
    expect(params.get('name')).toBe('Dispatch Local');
    expect(params.get('apiKey')).toBe('replace-with-local-key');
    expect(params.get('enabled')).toBe('false');
    expect(params.get('endpoint')).toBe(
      ['claude', 'claude-desktop', 'gemini', 'agy'].includes(target.app) ? base : base + '/v1',
    );
    expect(params.get('apiFormat')).toBe(target.app === 'claude-desktop' ? 'anthropic' : target.app === 'agy' ? 'gemini_native' :
      ['openclaw','mcode','kimi','dsh','omp','copilot','workbuddy','zcode'].includes(target.app) ? 'openai_chat' : null);
    expect(params.get('model')).toBe(target.requiresModel ? id : null);
    if (target.requiresModel) expect(() => ccSwitchLink(target, base)).toThrow();
  }
});

it('waits for a fresh successful inference, including the selected Pi model, after opening an import', () => {
  const setup: ClientSetup = { started: Date.now(), mode: 'create', model: 'team@effort-max' };
  const key = {
    id: 'fixture', name: 'Pi', createdAt: new Date().toISOString(), slotIds: ['team'],
    lastUsedAt: new Date().toISOString(), lastModel: setup.model,
  };
  expect(observedRequest(undefined, setup)).toBe(false);
  expect(observedRequest(key, setup)).toBe(false);
  const old = { ...key, lastSuccessAt: new Date(setup.started - 1000).toISOString() };
  const recent = { ...key, lastSuccessAt: new Date(setup.started + 1000).toISOString() };
  expect(observedRequest(old, setup)).toBe(false);
  expect(observedRequest({ ...recent, lastModel: 'team@effort-low' }, setup)).toBe(false);
  expect(observedRequest(recent, setup)).toBe(true);
});

it('labels both counts and hides colliding IDs in legacy configurations', () => {
  expect(view([single, group])).toContain('2 个槽位 · 4 ID');
  const markup = view([group, { ...single, slotId: 'team@effort-low' }]);
  expect(markup).toContain('保留的档位后缀');
  expect(markup).not.toContain('data-model-id="team@effort-low"');
  expect(markup).toContain('data-model-id="team@effort-max"');
});
