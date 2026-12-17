import { createElement as h, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { AgentAPI, AgentInfo, AgentPlan, AgentRequest, Routes, Slot, Takeover } from '../src/api/client';
import { GatewaySwitch, AgentDetails, AgentOutcome, AgentPreview, BatchControls, confirmLabel, agentModels, agentStatus, batchTargets, matchesPlan } from '../src/components/AgentAccess';
import { AgentPoster } from '../src/components/AgentPoster';
import EcosystemDeck from '../src/components/EcosystemDeck';
import { Workspace } from '../src/components/Workspace';
import { I18nContext, type Lang } from '../src/i18n';

const view = (node: ReactNode, lang: Lang) => renderToStaticMarkup(h(I18nContext.Provider, { value: lang }, node));
const base: AgentInfo = { id: 'claude', name: 'Claude Code', state: 'off', actions: ['takeover'], detected: true,
  kind: 'cli', files: ['.fixture/settings.json'] };
const managed: AgentInfo = { ...base, id: 'codex', name: 'Codex', state: 'managed', verified: true, model: 'daily',
  keyId: 'do-not-display-key-id', actions: ['restore', 'takeover', 'add'] };
const conflict: AgentInfo = { ...base, id: 'gemini', name: 'Gemini CLI', state: 'conflict', actions: ['forget'], issue: 'changed' };
const slot: Slot = { slotId: 'daily', displayName: 'Daily', maxTokens: 4096, maxOutputTokens: 512, supportsImages: false,
  targets: [{ upstreamId: 'sensitive-upstream-id', model: 'not-for-client' }] };
const routes: Routes = { version: 1, defaultSlotId: slot.slotId, slots: [slot] };
const api = (): AgentAPI => ({ sandbox: true, list: vi.fn(async () => [base, managed, conflict]), preview: vi.fn(), apply: vi.fn() });

it('scopes bulk changes to detected off agents and safe restores to managed defaults only', () => {
  const added: AgentInfo = { ...managed, id: 'pi', state: 'added' };
  const agents: AgentInfo[] = [
    base, managed, added, conflict, { ...base, id: 'antigravity' },
    { ...base, id: 'grokbuild', detected: false }, { ...base, id: 'hermes', actions: ['add'] },
    { ...conflict, id: 'opencode', issue: 'interrupted', actions: ['restore'] },
    { ...base, id: 'claude-desktop', state: 'assisted' },
    { ...base, id: 'workbuddy', defaultCapable: false },
    { ...managed, id: 'dsh', defaultCapable: false },
    { ...managed, id: 'zcode', issue: 'revoked' },
  ];
  expect(batchTargets(agents, 'takeover')).toEqual([base]);
  expect(batchTargets(agents, 'restore')).toEqual([managed]);
});

it.each(['zh','en'] as const)('offers exactly one restore path and a distinct remaining action in %s', lang => {
  const preview = vi.fn();
  const show = (managed: number, remaining: number, needsSetup = false) =>
    view(h(BatchControls, {managed, remaining, needsSetup, disabled:false, preview}), lang);
  const mixed = show(7,1);
  expect(mixed).toContain('data-agent="batch-connect"');
  expect(mixed).toContain(lang === 'zh' ? '预览接管 1 个' : 'Preview setup (1)');
  expect(mixed).toContain(lang === 'zh' ? '预览恢复 7 个' : 'Preview restore (7)');
  expect(show(7,1,true)).toMatch(/data-agent="batch-connect"[^>]*disabled/);
  expect(show(7,1,true)).not.toMatch(/data-agent="restore-all"[^>]*disabled/);
  const full = show(8,0,true);
  expect(full).not.toContain('data-agent="batch-connect"');
  expect(full).toContain('data-agent="restore-all"');
  expect(full).not.toContain('disabled');
  expect(full).toContain(lang === 'zh' ? '预览恢复 8 个' : 'Preview restore (8)');
  expect(show(0,8)).toContain(lang === 'zh' ? '预览接管 8 个' : 'Preview setup (8)');
  expect(show(0,0)).toBe('');
  expect(mixed).not.toContain('aria-checked');
  expect(preview).not.toHaveBeenCalled();
});

it('names the verified action and count, including empty plans and English singulars', () => {
  expect(confirmLabel('takeover',true,6)).toBe('接管 6 个客户端');
  expect(confirmLabel('restore',true,6)).toBe('恢复 6 个客户端');
  expect(confirmLabel('restore',false,2)).toBe('Restore 2 clients');
  expect(confirmLabel('takeover',false,1)).toBe('Connect 1 client');
  expect(confirmLabel('takeover',true,0)).toBe('无可应用项');
  expect(confirmLabel('restore',true)).toBe('还原配置');
  expect(confirmLabel('add',true)).toBe('仅添加');
  expect(confirmLabel('forget',true)).toBe('确认忘记');
});

it('offers only discoverable IDs including effort variants and never exposes private upstream IDs', () => {
  const options = agentModels({ ...routes, slots: [slot, { ...slot, slotId: 'studio', effortVariants: [{ effort: 'high' }, { effort: 'max' }] },
    { ...slot, slotId: 'studio@effort-high' }] });
  expect(options.map(o => o.id)).toEqual(['daily', 'studio@effort-max']);
  expect(options[0]?.preferred).toBe(true);
  expect(JSON.stringify(options)).not.toContain('sensitive-upstream-id');
});

it('binds the preview to the entire approved scope, including skipped members', () => {
  const request: AgentRequest = { ids: ['codex', 'claude'], action: 'takeover', model: 'daily' };
  const plan: AgentPlan = { id: 'one-use', request, items: [
    { id: 'codex', ok: true, files: ['.fixture/config.toml'] },
    { id: 'claude', ok: false, issue: 'conflict', files: [] },
  ] };
  expect(matchesPlan(plan, request)).toBe(true);
  for (const invalid of [{ ...request, model: 'studio' }, { ...request, ids: ['codex'] as const },
    { ...request, action: 'add' as const }]) {
    expect(matchesPlan(plan, { ...invalid, ids: [...invalid.ids] })).toBe(false);
  }
  expect(matchesPlan({ ...plan, items: plan.items.slice(1) }, request)).toBe(false);
  expect(matchesPlan({ ...plan, items: [plan.items[0]!, plan.items[0]!] }, request)).toBe(false);
  expect(matchesPlan({ ...plan, id: '' }, request)).toBe(false);
});

it.each(['zh', 'en'] as const)('makes native setup the desktop default while preserving manual and CC Switch options (%s)', lang => {
  const agents = api();
  const props = { agents, routes, status: null, getKey: vi.fn(), importing: false, setImporting: vi.fn(),
    bridge: { state: { status: 'bridged', configExists: true } as Takeover, toggle: vi.fn(), refresh: vi.fn(), busy: false } };
  const page = view(h(EcosystemDeck, props), lang);
  for (const control of ['overview', 'manual', 'search', 'refresh', 'sandbox', 'cc-switch'])
    expect(page).toContain('data-agent="' + control + '"');
  expect(page).not.toContain('data-agent="master"');
  expect(page).toContain('data-agent-row="antigravity"');
  expect(page).toMatch(/data-agent="gateway"[^>]+aria-checked="true"[^>]+disabled/);
  expect(page).not.toContain('sensitive-upstream-id');
  expect(page).toContain(lang === 'zh' ? '隔离演示' : 'Sandbox');
  const imported = view(h(EcosystemDeck, { ...props, importing: true }), lang);
  expect(imported.match(/eco-deeplink-btn/g)).toHaveLength(17);
  expect(imported).toContain('data-agent="overview"');
  expect(imported).toContain('data-agent="manual"');
  // App remounts the stage on every page transition, including CC Switch → manual.
  const manual = view(h(Workspace, { lang, page: 'client-manual', setPage: vi.fn(), mac: false,
    issue: false, diagnose: vi.fn(), notice: null,
    children: h(EcosystemDeck, { ...props, key: 'client-manual', manual: true, openManual: vi.fn() }),
  }), lang);
  expect(manual).toMatch(/data-page="ecosystem" aria-current="page"/);
  expect(manual).toContain('class="panel client-manual">');
  expect(manual).toMatch(/class="panel client-import" hidden/);
  expect(manual).not.toContain('data-agent="access"');
  expect(manual).toContain('data-agent="cc-switch"');
  expect(view(h(EcosystemDeck, { ...props, key: 'ecosystem' }), lang)).toContain('data-agent="access"');
  expect(props.getKey).not.toHaveBeenCalled();
  expect(agents.apply).not.toHaveBeenCalled();
});

it.each(['zh', 'en'] as const)('separates configuration, observed traffic and revoked keys (%s)', lang => {
  const zh = lang === 'zh';
  expect(agentStatus(managed, zh)).toBe(zh ? '已接管 · 已验证' : 'Managed · Verified');
  expect(agentStatus({ ...managed, state: 'added' }, zh)).toBe(zh ? '已添加 · 已验证' : 'Added · Verified');
  expect(agentStatus(base, zh)).toBe(zh ? '未接管' : 'Not managed');
  expect(agentStatus({ ...managed, verified: false }, zh)).toBe(zh ? '已接管' : 'Managed');
  expect(agentStatus({ ...managed, issue: 'revoked' }, zh)).toBe(zh ? '密钥已撤销' : 'Key revoked');
  const info = (agent: AgentInfo) => view(h(AgentDetails, {
    agent, disabled: false, start: vi.fn(), close: vi.fn(), manual: vi.fn(), ccSwitch: vi.fn(),
  }), lang);
  const details = info(managed);
  expect(details).not.toContain(managed.keyId);
  expect(details).not.toContain('data-agent="add"');
  for (const action of ['takeover', 'restore']) expect(details).toContain('data-agent="' + action + '"');
  const drift = info(conflict);
  expect(drift).toContain('data-agent="forget"');
  expect(drift).not.toContain('data-agent="restore"');
  expect(info({ ...conflict, issue: 'interrupted', actions: ['restore'] })).toContain('data-agent="restore"');
});

it.each(['zh', 'en'] as const)('guards native mutations with preview, skipped conflicts and destructive acknowledgement (%s)', lang => {
  const agents = api();
  const apply = vi.fn();
  const props = { api: agents, routes, apply, cancel: vi.fn() };
  const single = view(h(AgentPreview, { ...props, operation: { action: 'takeover', targets: [managed] } }), lang);
  expect(single).not.toContain('data-agent="mode"');
  expect(single).not.toContain('value="add"');
  expect(single).not.toContain('value="takeover"');
  expect(single.match(/<select/g)).toHaveLength(1);
  expect(single).toContain(lang === 'zh' ? '新会话的请求默认经 Dispatch 本机网关转发' : 'New sessions default to the local Dispatch gateway');
  expect(single).toContain('data-agent="model"');
  expect(single).toContain('data-agent="all-slots"');
  expect(single).toContain(lang === 'zh' ? '今后新增' : 'future slots');
  expect(single).not.toContain(lang === 'zh' ? '授权槽位' : 'Allowed slot');
  const add = view(h(AgentPreview, { ...props, operation: { action: 'add', targets: [managed], skipped: [conflict] } }), lang);
  expect(add).not.toContain('data-agent="mode"');
  for (const text of ['daily', 'Gemini CLI', lang === 'zh' ? '可能产生费用' : 'Charges may apply',
    lang === 'zh' ? '保留当前默认模型' : 'keep the current default']) expect(add).toContain(text);
  expect(add).toContain(lang === 'zh' ? '选用 Dispatch 模型后，请求经 Dispatch 本机网关转发' : 'Selecting the Dispatch model routes requests through the local Dispatch gateway');
  expect(add).not.toContain('do-not-display-key-id');
  expect(add).toMatch(/data-agent="confirm" disabled/);
  const forget = view(h(AgentPreview, { ...props, operation: { action: 'forget', targets: [conflict] } }), lang);
  expect(forget).not.toContain('<select');
  expect(forget).toContain('data-agent="ack-forget"');
  expect(forget).toContain(lang === 'zh' ? '当前文件保持不变' : 'Current files stay unchanged');
  expect(forget).toContain(lang === 'zh' ? '删除原配置备份' : 'deletes the original backup');
  expect(forget).toMatch(/data-agent="confirm" disabled/);
  expect(apply).not.toHaveBeenCalled();
  expect(agents.apply).not.toHaveBeenCalled();
});

it.each(['zh', 'en'] as const)('aggregates batch outcomes and explains a forgotten client without a restart prompt (%s)', lang => {
  const clients: AgentInfo[] = [{ ...base, restart: true },
    { ...managed, kind: 'shared', restart: true, verified: false }, conflict];
  const props = { clients, sandbox: false, busy: false, refresh: vi.fn(), dismiss: vi.fn() };
  const outcome = view(h(AgentOutcome, { ...props, outcome: {
    action: 'takeover', conflicts: [conflict], results: [
      { id: 'claude', ok: true, files: [] }, { id: 'codex', ok: true, files: [] },
      { id: 'pi', ok: false, files: [], issue: 'unsupported' }, { id: 'hermes', ok: false, files: [], issue: 'unsupported' },
    ],
  } }), lang);
  expect(outcome).toContain(lang === 'zh' ? '已完成 2 项' : '2 completed');
  expect(outcome).toContain(lang === 'zh' ? '跳过或未完成 3 项' : '3 skipped or incomplete');
  expect(outcome).toContain('pi, hermes');
  expect(outcome.match(lang === 'zh' ? /重新打开/g : /Reopen/g)).toHaveLength(1);
  expect(outcome).toContain(lang === 'zh' ? 'Claude Code · 重启 CLI 并新建会话' : 'Claude Code · Restart the CLI and start a new session');
  expect(outcome).not.toMatch(/Gemini CLI · (重启|Restart)/);
  const forgotten = view(h(AgentOutcome, { ...props, outcome: {
    action: 'forget', conflicts: [], results: [{ id: conflict.id, ok: true, files: [] }],
  } }), lang);
  expect(forgotten).toContain(lang === 'zh' ? '请手动检查' : 'manually');
  expect(forgotten).not.toContain(lang === 'zh' ? '重新打开' : 'Reopen');
});

it.each(['zh', 'en'] as const)('shows next steps only for the actions and clients that succeeded (%s)', lang => {
  const zh = lang === 'zh';
  const client: AgentInfo = { ...base, id: 'zcode', name: 'ZCode', kind: 'desktop', restart: true };
  const result = (agent: AgentInfo, action: 'add' | 'restore' | 'takeover', sandbox = false) => view(h(AgentOutcome, {
    clients: [agent], sandbox, busy: false, refresh: vi.fn(), dismiss: vi.fn(),
    outcome: { action, conflicts: [], results: [{ id: agent.id, ok: true, files: [] }] },
  }), lang);
  const added = result(client, 'add');
  expect(added).toContain(zh ? 'ZCode · 完全退出后重新打开' : 'ZCode · Quit and reopen the app');
  expect(added).toContain(zh ? '手动选择 Dispatch' : 'Select Dispatch manually');
  expect(added).toContain(zh ? '原默认模型不变' : 'default model is unchanged');
  expect(added).toContain('data-agent="result-refresh"');
  expect(added).toContain('data-agent="result-dismiss"');
  const restored = result(client, 'restore');
  expect(restored).toContain(zh ? '完全退出后重新打开' : 'Quit and reopen the app');
  expect(restored).not.toMatch(/Dispatch|result-refresh|发送一次请求|Send a request/);
  const noRestart = result({ ...base, id: 'opencode', name: 'OpenCode' }, 'add');
  expect(noRestart).toContain(zh ? '手动选择 Dispatch' : 'Select Dispatch manually');
  expect(noRestart).not.toMatch(/重启|重新打开|restart|reopen/i);
  expect(result({ ...base, id: 'openclaw', kind: 'shared', name: 'OpenClaw', restart: true }, 'takeover'))
    .toContain(zh ? '重启 OpenClaw Gateway' : 'Restart the OpenClaw Gateway');
  const copilot = { ...base, id: 'copilot' as const, name: 'Copilot', restart: true };
  expect(result(copilot, 'takeover')).toContain('dispatch/primary');
  expect(result(copilot, 'restore')).not.toContain('dispatch/primary');
  const verified = result({ ...managed, restart: true }, 'takeover');
  expect(verified).toContain(zh ? '请求已验证 1/1' : 'Requests verified 1/1');
  expect(verified).not.toMatch(/重启|restart|result-refresh|do-not-display-key-id/i);
  const demo = result(client, 'add', true);
  expect(demo).toContain(zh ? '仅更新了隔离目录' : 'Only sandbox files changed');
  expect(demo).not.toMatch(/Dispatch|重新打开|reopen|result-refresh/i);
});

it.each(['zh', 'en'] as const)('offers a status refresh after an unknown or failed outcome (%s)', lang => {
  for (const results of [[], [{ id: base.id, ok: false, files: [] }]]) {
    const page = view(h(AgentOutcome, {
      clients: [{ ...base, restart: true }], sandbox: false, busy: false, refresh: vi.fn(), dismiss: vi.fn(),
      outcome: { action: 'takeover', conflicts: [], results },
    }), lang);
    expect(page).toContain('data-agent="result-refresh"');
    expect(page).toContain(lang === 'zh' ? '刷新状态' : 'Refresh status');
    expect(page).not.toMatch(/重启|restart|发送一次请求|Send a request/i);
  }
});

it('gives each client a different composition even after removing its colors and unique IDs', () => {
  const ids = ['antigravity','claude','claude-desktop','codex','gemini','opencode','pi','hermes','grokbuild',
    'openclaw','kimi','omp','dsh','mcode','copilot','copilot-vscode','workbuddy','workbuddy-global',
    'codebuddy','zcode','qoder','qoder-cn','qoder-desktop','qoder-desktop-cn'] as const;
  const compositions = ids.map(id => {
    const svg = view(h(AgentPoster,{id}), 'zh');
    expect(svg).toContain('data-agent-art="'+id+'"');
    expect(svg).not.toMatch(/<(image|script|foreignObject|animate)\b/i);
    return svg.split('</defs>')[1]?.replace(/ (?:fill|stroke|opacity|stop-color)="[^"]*"/g, '');
  });
  expect(new Set(compositions).size).toBe(ids.length);
});

it.each(['zh','en'] as const)('offers setup directly when the route list is empty (%s)',lang => {
  const props = {agents:api(),status:null,routes:{...routes,slots:[]},getKey:vi.fn(),importing:false,
    setImporting:vi.fn(),configure:vi.fn(),hasProviders:false};
  expect(view(h(EcosystemDeck,props),lang)).toContain(lang==='zh' ? '添加供应商' : 'Add provider');
  expect(view(h(EcosystemDeck,{...props,hasProviders:true}),lang)).toContain(lang==='zh' ? '配置槽位' : 'Configure slots');
  expect(view(h(EcosystemDeck,{...props,routes,hasProviders:true}),lang)).not.toContain('data-agent="configure"');
});

it.each(['zh','en'] as const)('keeps Antigravity review available with no routes after drift (%s)', lang => {
  const toggle = vi.fn();
  const props = { agents: {...api(),sandbox:false}, routes:{...routes,slots:[]}, status:null,
    getKey:vi.fn(), importing:false,setImporting:vi.fn(),
    bridge:{state:{status:'external_drift',configExists:true,gatewayEnabled:true} as Takeover,
      toggle, refresh:vi.fn(),busy:false} };
  const page = view(h(EcosystemDeck,props),lang);
  expect(page).toContain('data-agent="review"');
  expect(page).not.toMatch(/data-agent="review"[^>]*disabled/);
  expect(page).toContain(lang==='zh'?'待核对':'Review needed');
  expect(toggle).not.toHaveBeenCalled();
});

it.each(['zh','en'] as const)('includes custom named Claude Desktop slots and keeps earlier registration reversible (%s)', lang => {
  const zh = lang === 'zh';
  const client: AgentInfo = { ...base, id: 'claude-desktop', kind: 'desktop', name: 'Claude Desktop', actions: ['takeover', 'add'] };
  const props = { api: api(), apply: vi.fn(), cancel: vi.fn() };
  const supported = { ...slot, slotId: 'claude-sonnet-4', displayName: 'Writing' };
  {
    const operation = { action: 'takeover' as const, targets: [client] };
    const many = Array.from({length:201}, (_,i)=>({...slot,slotId:'custom-'+i}));
    const blocked = view(h(AgentPreview, { ...props, operation, routes: {...routes,slots:many} }), lang);
    expect(blocked).toContain('200');
    expect(blocked).toMatch(/data-agent="confirm" disabled/);
    const preview = view(h(AgentPreview, { ...props, operation, routes: { ...routes, slots: [slot, supported] } }), lang);
    expect(preview).not.toContain('data-agent="mode"');
    expect(preview).not.toContain(zh ? '仅添加' : 'Add only');
    expect(preview).toContain(zh ? '第三方模式' : 'third-party mode');
    expect(preview).toContain('value="claude-sonnet-4"');
    expect(preview).toContain('value="daily"');
  }
  const added: AgentInfo = { ...client, state: 'added', actions: ['restore','add'] };
  const undo = view(h(AgentPreview, { ...props, routes, operation: { action: 'restore', targets: [added] } }), lang);
  expect(undo).toContain(zh ? '撤销添加' : 'Undo addition');
  expect(undo).not.toContain('data-agent="model"');
});


it.each(['zh','en'] as const)('uses the previous slot, keeps the addition on switch-off and separates full restore (%s)', lang => {
  const added: AgentInfo = { ...managed, state: 'added', defaultCapable: true, model: 'personal' };
  const upgraded: AgentInfo = { ...managed, defaultCapable: true, restoreToAdded: true };
  const options = { ...routes, slots: [slot, { ...slot, slotId: 'personal', displayName: 'Personal' }] };
  const props = { api: api(), routes: options, apply: vi.fn(), cancel: vi.fn() };
  const preview = view(h(AgentPreview, { ...props, operation: { action: 'takeover', targets: [added] } }), lang);
  expect(preview).toContain('data-agent="upgrade-added"');
  expect(preview).toMatch(/value="personal" selected/);
  expect(preview).not.toMatch(/data-agent="mode"|type="radio"|value="daily" selected/);
  const info = (agent: AgentInfo) => view(h(AgentDetails, {
    agent, disabled: false, start: vi.fn(), close: vi.fn(), manual: vi.fn(), ccSwitch: vi.fn(),
  }), lang);
  expect(info(added)).not.toContain('data-agent="full-restore"');
  expect(info(added)).not.toContain('data-agent="add"');
  expect(info(added)).toContain('data-agent="takeover"');
  expect(info(upgraded)).toContain('data-agent="full-restore"');
  expect(info({ ...upgraded, preserveEdits: true })).toContain('data-agent="preserve-edits"');
  const restore = { action: 'restore' as const, targets: [upgraded] };
  const stage = view(h(AgentPreview, { ...props, operation: restore }), lang);
  expect(stage).toContain('data-agent="restore-to-added"');
  expect(stage).not.toMatch(/data-agent="restore-original"|<select/);
  const all = view(h(AgentPreview, { ...props, operation: { ...restore, fullRestore: true } }), lang);
  expect(all).toContain('data-agent="restore-original"');
  expect(all).not.toContain('data-agent="restore-to-added"');
  expect(all).toContain(lang === 'zh' ? '还原到添加前' : 'Restore pre-add settings');
  const result = view(h(AgentOutcome, {
    clients: [added], sandbox: false, busy: false, refresh: vi.fn(), dismiss: vi.fn(),
    outcome: { action: 'restore', conflicts: [], results: [{ id: 'codex', ok: true, files: [], restoreToAdded: true }] },
  }), lang);
  expect(result).toContain('data-agent="restored-added"');
  expect(result).not.toContain('data-agent="result-refresh"');
  expect(props.apply).not.toHaveBeenCalled();
});

it('never accepts the other kind of restore under the same action and ID', () => {
  const request: AgentRequest = { ids: ['codex'], action: 'restore' };
  const full = { ...request, fullRestore: true };
  const plan: AgentPlan = { id: 'restore', request, items: [{ id: 'codex', ok: true, files: [] }] };
  expect(matchesPlan(plan, full)).toBe(false);
  expect(matchesPlan({ ...plan, request: full }, request)).toBe(false);
  expect(matchesPlan({ ...plan, request: full }, full)).toBe(true);
  const client = { ...managed, restoreToAdded: true };
  const partial = { ...plan, items: plan.items.map(item => ({ ...item, restoreToAdded: true })) };
  expect(matchesPlan(plan, request, [client])).toBe(false);
  expect(matchesPlan(partial, request, [managed])).toBe(false);
  expect(matchesPlan(partial, request, [client])).toBe(true);
  expect(matchesPlan({ ...partial, request: full }, full, [client])).toBe(false);
  expect(matchesPlan({ ...plan, request: full }, full, [client])).toBe(true);
});

it.each(['zh', 'en'] as const)('offers temporary launch as a separate non-writing action (%s)', lang => {
  const zh = lang === 'zh';
  const launched: AgentInfo = { ...base, actions: ['takeover', 'launch'] };
  expect(confirmLabel('launch', zh)).toBe(zh ? '启动客户端' : 'Launch client');
  const info = (agent: AgentInfo, sandbox = false) => view(h(AgentDetails, {
    agent, disabled: false, start: vi.fn(), close: vi.fn(), manual: vi.fn(), ccSwitch: vi.fn(), sandbox,
  }), lang);
  expect(info(launched)).toContain('data-agent="launch"');
  expect(info(launched)).toContain(zh ? '临时启动' : 'Temporary launch');
  expect(info(launched, true)).not.toContain('data-agent="launch"');
  expect(info(base)).not.toContain('data-agent="launch"');
  const preview = view(h(AgentPreview, {
    api: api(), routes, cancel: vi.fn(), apply: vi.fn(),
    operation: { action: 'launch', targets: [launched] },
  }), lang);
  expect(preview).toContain(zh ? '本次启动模型' : 'Launch model');
  expect(preview).toContain(zh ? '不修改客户端配置' : 'Client settings are not changed');
  expect(preview).toContain(zh ? '临时密钥通过环境变量传入' : 'passed through environment variables');
  expect(preview).not.toContain(zh ? '每个客户端使用独立密钥' : 'Each client key covers');
  expect(preview).not.toContain('data-agent="batch"');
  const outcome = view(h(AgentOutcome, {
    clients: [launched], sandbox: false, busy: false, refresh: vi.fn(), dismiss: vi.fn(),
    outcome: { action: 'launch', conflicts: [], results: [{ id: 'claude', ok: true, files: [] }] },
  }), lang);
  expect(outcome).toContain(zh ? '已启动 1 个客户端' : '1 client launched');
  expect(outcome).toContain(zh ? '临时密钥在进程退出或 Dispatch 退出时撤销' : 'revoked when the process exits or Dispatch quits');
  expect(outcome).not.toContain('data-agent="result-refresh"');
});

it.each(['zh', 'en'] as const)('uses one unlabelled visual switch with a stable accessible name and confirmed state (%s)', lang => {
  for (const managed of [true, false]) {
    const change = vi.fn();
    const html = view(h(GatewaySwitch, { name: 'Example', managed, disabled: false, change }), lang);
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html).toContain('role="switch"');
    expect(html).toContain('aria-checked="' + managed + '"');
    expect(html).toContain('aria-label="Example · ' + (lang === 'zh' ? '网关接管' : 'Gateway takeover') + '"');
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toMatch(/><\/button>$/);
    expect(html).not.toContain('disabled');
    expect(change).not.toHaveBeenCalled();
  }
});
