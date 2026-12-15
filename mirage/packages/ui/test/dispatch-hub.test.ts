import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { DispatchAPI, DispatchPoolReport, DispatchPoolState, DispatchTask } from '../src/api/client';
import DispatchHub, { type DispatchHubInitial, verificationTransition } from '../src/components/DispatchHub';
import DispatchPoolView, { type DispatchPoolInitial } from '../src/components/DispatchPoolView';
import DispatchLogsView, { LogReader, loadPoolReport, type DispatchLogsInitial } from '../src/components/DispatchLogsView';
import { toggleHeadlessAccess } from '../src/dispatch';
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
  poolPage: vi.fn(),
  poolReport: vi.fn(),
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

function renderLogs(
  initial: DispatchLogsInitial,
  lang: Lang = 'zh',
  api: DispatchAPI = stubApi,
  props: { initialTaskId?: string } = {},
) {
  return renderToStaticMarkup(
    h(
      I18nContext.Provider,
      { value: lang },
      h(DispatchLogsView, {
        api,
        initial,
        ...props,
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


it('keeps report metrics and optimization details bound to the pool source', () => {
  const desktop = renderLogs(
    { tasks: [sampleTask], detail: sampleTask, report: sampleReport, showProfiles: true },
    'en',
    stubApi,
    { initialTaskId: sampleTask.id },
  );
  expect(desktop).toContain('data-log-source="desktop"');
  expect(desktop).not.toContain('High first-pass rate and low latency');
  expect(desktop).toContain('The dispatch report covers Agent pool jobs only.');
  expect(desktop).not.toContain('暂无足够样本');

  const loading = renderLogs({ tasks: [sampleTask], detail: sampleTask, showProfiles: true });
  expect(loading).toContain('data-report-status="loading"');
  expect(loading).not.toContain('4,820');
  expect(loading).not.toContain('暂无足够样本');
});

it('shows active remedies and only treats real report data as samples', () => {
  const activeReport: DispatchPoolReport = {
    ...sampleReport,
    profiles: [],
    errors: [],
    remedies: {
      active: [{
        patch_id: 'abcdef1234567890',
        rule: 'auth_error',
        route: 'mirage-review-01',
        pool: 'mirage',
        until: 1797000600,
      }],
      rules: sampleReport.remedies.rules,
    },
  };
  const active = renderLogs(
    { tasks: [sampleTask], detail: sampleTask, report: activeReport, showProfiles: true },
    'en',
  );
  expect(active).toContain('data-hub-active-remedies');
  expect(active).toContain('auth_error');
  expect(active).toContain('mirage-review-01');
  expect(active).toContain('#34567890');
  expect(active).not.toContain('Not enough samples yet.');

  const empty = renderLogs({
    tasks: [sampleTask],
    detail: sampleTask,
    showProfiles: true,
    report: {
      ...sampleReport,
      profiles: [],
      errors: [],
      remedies: { active: [], rules: sampleReport.remedies.rules },
    },
  }, 'en');
  expect(empty).toContain('Not enough samples yet.');
  expect(empty).not.toContain('data-hub-remedies');
});

it('reports load failures instead of fabricating an empty pool report', async () => {
  const desktop = await loadPoolReport(stubApi, 'desktop', 7);
  expect(desktop).toEqual({ key: 'desktop:7', status: 'unavailable' });
  expect(stubApi.poolReport).not.toHaveBeenCalled();

  const failedApi = { poolReport: vi.fn(async () => { throw Error('busy'); }) } as Pick<DispatchAPI, 'poolReport'>;
  expect(await loadPoolReport(failedApi, 'pool', 7)).toEqual({ key: 'pool:7', status: 'error' });

  const workingApi = { poolReport: vi.fn(async () => sampleReport) } as Pick<DispatchAPI, 'poolReport'>;
  expect(await loadPoolReport(workingApi, 'pool', 30)).toEqual({ key: 'pool:30', status: 'ready', report: sampleReport });
  expect(workingApi.poolReport).toHaveBeenCalledWith(30);
});

it('detects expired, replaced, or scope-invalid verification prompts', () => {
  const prompt = { code: 'a'.repeat(24), expiresAt: 301_000, cliPath: '/tmp/agent-dispatch', prompt: 'x' };
  const pending = { code: prompt.code, expiresAt: prompt.expiresAt };
  const last = { source: 'cli' as const, agent: 'claude', verifiedAt: 2_000, stale: false };
  expect(verificationTransition(undefined, { pending }, prompt, 2_000)).toBeNull();
  expect(verificationTransition({ pending }, { pending }, prompt, 2_000)).toBeNull();
  expect(verificationTransition({ pending }, { last }, prompt, 3_000)).toBe('verified');
  expect(verificationTransition({ pending }, {}, prompt, 3_000)).toBe('expired');
  expect(verificationTransition({ pending }, { last: { ...last, stale: true } }, prompt, 3_000)).toBe('expired');
  const old = { source: 'cli' as const, agent: 'claude', verifiedAt: 500, stale: false };
  expect(verificationTransition({ pending, last: old }, { last: old }, prompt, 3_000)).toBe('expired');
  expect(verificationTransition({ pending }, {
    pending: { code: 'b'.repeat(24), expiresAt: prompt.expiresAt },
  }, prompt, 3_000)).toBe('expired');
  expect(verificationTransition({ pending }, { pending }, prompt, prompt.expiresAt + 1)).toBe('expired');
});

it('rolls back local policy and reports access-save failures', async () => {
  const policy = { version: 1 as const, configured: true, enabled: false, api: true, agents: true };
  const saved = { ...policy, enabled: true };
  const successApi = {
    setHeadlessAccess: vi.fn(async () => saved),
  } as unknown as Parameters<typeof toggleHeadlessAccess>[0];
  expect(await toggleHeadlessAccess(successApi, 'enabled', policy)).toEqual({ saved, error: false });
  expect(successApi.setHeadlessAccess).toHaveBeenCalledWith('enabled', true, policy);

  const rejected = {
    setHeadlessAccess: vi.fn(async () => { throw Error('conflict'); }),
    headlessAccess: vi.fn(async () => policy),
  } as unknown as Parameters<typeof toggleHeadlessAccess>[0];
  expect(await toggleHeadlessAccess(rejected, 'enabled', policy)).toEqual({ saved: policy, error: true });

  const bothFail = {
    setHeadlessAccess: vi.fn(async () => { throw Error('conflict'); }),
    headlessAccess: vi.fn(async () => { throw Error('unreadable'); }),
  } as unknown as Parameters<typeof toggleHeadlessAccess>[0];
  expect(await toggleHeadlessAccess(bothFail, 'enabled', policy)).toEqual({ saved: undefined, error: true });
});

it('shows loading and unsynced states instead of fake empty pool panels', () => {
  const loading = renderPool({});
  expect(loading).toContain('data-dispatch-pool="loading"');
  expect(loading).toContain('data-pool-loading');
  expect(loading).not.toContain('未检测到');
  expect(loading).not.toContain('供应商库暂无启用模型');

  const policy = { version: 1 as const, enabled: true, api: true, agents: true, configured: true };
  for (const [error, copy] of [
    ['binding_stale', '调度绑定已变化'],
    ['verify_failed', '同步校验未通过'],
    [undefined, '资源池尚未生成或同步绑定'],
  ] as const) {
    const html = renderPool({ policy, poolState: { ...samplePool, synced: false, error } });
    expect(html).toContain('data-pool-unsynced');
    expect(html).toContain(copy);
    expect(html).toContain('data-pool-retry');
  }
});
