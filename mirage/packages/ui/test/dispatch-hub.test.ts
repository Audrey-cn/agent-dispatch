import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { DispatchAPI, DispatchPoolReport, DispatchPoolState, DispatchTask } from '../src/api/client';
import DispatchHub, { type DispatchHubInitial } from '../src/components/DispatchHub';
import DispatchPoolView, { type DispatchPoolInitial } from '../src/components/DispatchPoolView';
import DispatchLogsView, { LogReader, type DispatchLogsInitial } from '../src/components/DispatchLogsView';
import { I18nContext, type Lang } from '../src/i18n';

const stubApi = {
  status: vi.fn(),
  routes: vi.fn(),
  list: vi.fn(),
  page: vi.fn(),
  overview: vi.fn(),
  get: vi.fn(),
  run: vi.fn(),
  review: vi.fn(),
  cancel: vi.fn(),
  pickAgentBinary: vi.fn(),
  onChange: () => () => {},
} as unknown as DispatchAPI;

const samplePool: DispatchPoolState = {
  catalog: [
    {
      id: 'p1::demo/fast',
      upstreamId: 'p1',
      provider: 'Provider One',
      model: 'demo/fast',
      protocol: 'openai',
    },
    {
      id: 'p2::demo/pro',
      upstreamId: 'p2',
      provider: 'Provider Two',
      model: 'demo/pro',
      protocol: 'anthropic',
      blocked: 'unavailable',
    },
  ],
  agents: [
    { id: 'claude', name: 'Claude Code', installed: true },
    { id: 'codex', name: 'Codex CLI', installed: false, note: 'Not found in standard locations' },
  ],
  config: {
    enabledModels: [{ upstreamId: 'p1', model: 'demo/fast' }],
    enabledAgents: ['claude'],
    capabilities: ['docs', 'summarize', 'review', 'extract', 'draft', 'frontend', 'code', 'patch', 'vision'],
    limit: 500,
    adaptive: true,
  },
  cliPath: '/tmp/mirage/bin/agent-dispatch',
  projectDir: '/tmp/mirage/dispatch-project',
  synced: true,
  pin: 'a'.repeat(64),
  routeCount: 2,
};

const sampleTask: DispatchTask = {
  id: '0123456789abcdef'.repeat(2),
  kind: 'summarize',
  state: 'failed',
  createdAt: 1797000000000,
  input: 'raw brief text',
  route: 'mirage-pool-01',
  pool: 'mirage-pool',
  provider: 'Provider One',
  model: 'demo/fast',
  elapsedMs: 1420,
  recovery: {
    category: 'rate_limit',
    action: 'retry',
    hint: 'Switch to another model or wait for cooldown.',
  },
};

const sampleReport: DispatchPoolReport = {
  hasQueue: true,
  days: 7,
  savings: {
    tasks: 12,
    attempts: 14,
    firstPass: 10,
    manualApproved: 1,
    reworkRecovered: 1,
    jsonRepairs: 2,
    verified: 11,
    failed: 1,
    cancelled: 0,
    unsettled: 0,
    rateLimited: 1,
    totalTokens: 4820,
  },
  profiles: [
    {
      route: 'mirage-pool-01',
      pool: 'mirage-pool',
      kind: 'api',
      capability: 'summarize',
      attempts: 10,
      accepted: 9,
      failed: 1,
      review: 0,
      uncertain: 0,
      firstPassRate: 0.9,
      medianMs: 1200,
      totalTokens: 3200,
      priorityDelta: -1,
      adviceCode: 'promote',
      explanation: 'High first-pass rate and low latency',
      diagnostics: [],
    },
  ],
  errors: [
    {
      id: sampleTask.id,
      kind: 'summarize',
      state: 'failed',
      reason: 'rate_limited',
      category: 'rate_limit',
      action: 'retry',
      hint: 'Provider throttled requests.',
      route: 'mirage-pool-01',
      model: 'demo/fast',
      createdAt: 1797000000000,
    },
  ],
  remedies: {
    active: [],
    rules: [
      {
        code: 'rate_limited',
        kind: 'transient',
        seconds_from_failure: 60,
        recovery: 'Back off and try an alternate route in the same pool.',
      },
    ],
  },
};

function renderHub(initial: DispatchHubInitial, lang: Lang = 'zh') {
  return renderToStaticMarkup(
    h(
      I18nContext.Provider,
      { value: lang },
      h(DispatchHub, {
        api: stubApi,
        initial,
      }),
    ),
  );
}

function renderPool(initial: DispatchPoolInitial, lang: Lang = 'zh') {
  return renderToStaticMarkup(
    h(
      I18nContext.Provider,
      { value: lang },
      h(DispatchPoolView, {
        api: stubApi,
        openProviders: vi.fn(),
        initial,
      }),
    ),
  );
}

function renderLogs(initial: DispatchLogsInitial, lang: Lang = 'zh') {
  return renderToStaticMarkup(
    h(
      I18nContext.Provider,
      { value: lang },
      h(DispatchLogsView, {
        api: stubApi,
        initial,
      }),
    ),
  );
}

it.each(['zh', 'en'] as const)(
  'renders Tab 1 (DispatchHub) with pure CLI one-prompt connect, positive switch copy, zero MCP UI, and no duplicate jump cards in %s',
  (lang) => {
    const html = renderHub(
      {
        policy: { version: 1, enabled: true, api: true, agents: true, configured: true },
        receipt: { last: { source: 'cli', agent: 'claude', verifiedAt: 1797000000000, stale: false } },
      },
      lang,
    );

    expect(html).toContain('data-dispatch-hub="ready"');
    expect(html).toContain('dh-hero-equal');
    expect(html).toContain('data-headless="enabled"');
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain('data-connect-prompt="true"');
    expect(html).toContain('data-verified="cli"');
    // Zero MCP fallback, zero duplicate bottom jump cards, zero channel toggles on Hub
    expect(html).not.toContain('MCP');
    expect(html).not.toContain('data-copy-mcp-json');
    expect(html).not.toContain('data-jump-pool');
    expect(html).not.toContain('data-jump-logs');
    expect(html).not.toContain('data-headless="api"');
    expect(html).not.toContain('data-headless="agents"');
    expect(html).not.toContain('<details');
  },
);

it('reflects paused switch state cleanly and hides verified badge when disabled', () => {
  const html = renderHub({
    policy: { version: 1, enabled: false, api: true, agents: true, configured: true },
    receipt: { last: { source: 'cli', agent: 'claude', verifiedAt: 1797000000000, stale: false } },
  });
  expect(html).toContain('aria-checked="false"');
  expect(html).toContain('已暂停');
  expect(html).not.toContain('data-verified="cli"');
});

it.each(['zh', 'en'] as const)(
  'renders Tab 2 (Dispatch Pool) with Mirage flat panels, right-aligned checkboxes, styled secondary actions, and no manual rescan button in %s',
  (lang) => {
    const html = renderPool(
      {
        policy: { version: 1, enabled: true, api: true, agents: true, configured: true },
        poolState: samplePool,
      },
      lang,
    );
    expect(html).toContain('data-dispatch-pool="ready"');
    expect(html).toContain('dh-pool-panel');
    expect(html).toContain('dh-flat-row');
    expect(html).toContain('data-headless="agents"');
    expect(html).toContain('data-headless="api"');
    expect(html).toContain('data-pool-agent="claude"');
    expect(html).toContain('data-pool-agent="codex"');
    expect(html).toContain('data-pick-agent="codex"');
    expect(html).toContain('data-pool-model="p1::demo/fast"');
    expect(html).toContain('data-pool-model="p2::demo/pro"');
    expect(html).toContain('class="secondary-button dh-tool-btn" data-open-policy="true"');
    expect(html).toContain('class="secondary-button dh-tool-btn" data-open-providers="true"');
    // Right-side checkboxes: checkbox appears after item label inside both agent & model rows
    expect(html.indexOf('Claude Code')).toBeLessThan(html.indexOf('id="dh-pool-agent-claude"'));
    const modelRow = html.slice(html.indexOf('data-pool-model="p1::demo/fast"'));
    expect(modelRow.indexOf('demo/fast')).toBeLessThan(modelRow.indexOf('class="dh-checkbox"'));
    // 5 fixed orthogonal specialty role rows (zero free-text keyword inputs)
    expect(html).toContain('data-pool-section="roles"');
    for (const role of ['docs', 'frontend', 'code', 'review', 'vision']) {
      expect(html).toContain(`data-role-row="${role}"`);
    }
    // No manual rescan button — silently refreshes on mount & focus
    expect(html).not.toContain('data-pool-refresh');
    expect(html).not.toContain('重新扫描');
    expect(html).not.toContain('Rescan local agents');
    // Policy modal stays closed by default
    expect(html).not.toContain('data-policy-modal');
  },
);

it.each(['zh', 'en'] as const)(
  'renders Tab 3 (Task Logs) with compact KPI strip, expandable optimization drawer, and receipt recovery in %s',
  (lang) => {
    const html = renderLogs(
      {
        tasks: [sampleTask],
        detail: sampleTask,
        report: sampleReport,
        showProfiles: true,
      },
      lang,
    );
    expect(html).toContain('data-dispatch-logs="ready"');
    expect(html).toContain('data-queue-detail="' + sampleTask.id + '"');
    expect(html).toContain('Switch to another model or wait for cooldown.');
    expect(html).toContain('4,820');
    expect(html).toContain('High first-pass rate and low latency');
    expect(html).toContain('Back off and try an alternate route in the same pool.');
    expect(html).toContain('Provider throttled requests.');
  },
);


it('drops late details and rejects the previous decision across sources or rows', async () => {
  const reader = new LogReader(), shown = vi.fn(), acted = vi.fn();
  const a = {...sampleTask,id:'a'}, b = {...sampleTask,id:'b'};
  let finish!: (row: DispatchTask) => void;
  const old = reader.read('pool',a.id,() => new Promise<DispatchTask>(res => { finish=res; }),shown);
  await reader.read('desktop',b.id,async () => b,shown);
  finish(a); await old;
  expect(shown.mock.calls).toEqual([[b]]);
  for (const task of [a,b]) if (reader.owns('desktop',b.id,task)) acted(task.id);
  expect(acted.mock.calls).toEqual([['b']]);
  expect(reader.owns('pool',b.id,b)).toBe(false);
  reader.clear();
  expect(reader.owns('desktop',b.id,b)).toBe(false);
  await reader.read('desktop',a.id,async () => b,shown);
  expect(shown).toHaveBeenCalledTimes(1);
});

it('never renders missing route totals as zero or fabricates a managed CLI', () => {
  for (const n of [null, 0, 81]) {
    const reading = {totalTokens:null,knownTokens:n,externalAttempts:2,meteredAttempts:n===null?0:1};
    const detail = {...sampleTask,executor:'cli' as const};
    const html = renderLogs({tasks:[detail],detail,showProfiles:true,report:{...sampleReport,
      savings:{...sampleReport.savings,...reading},profiles:[{...sampleReport.profiles[0]!,...reading}]}}, 'en');
    expect(html.split(n === null ? 'Unknown · Metered 0/2' : 'Partial ' + n + ' · Metered 1/2')).toHaveLength(3);
    expect(html).toContain('CLI');
    expect(html).not.toContain('Claude Code');
  }
});
