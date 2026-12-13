import { createElement as h, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { DispatchTask } from '../src/api/client';
import { PanelContent, verificationPrompt } from '../src/components/DispatchPanel';
import { JobDetail } from '../src/components/TaskCenter';
import { TaskRow } from '../src/components/TaskRows';
import { Workspace } from '../src/components/Workspace';
import { I18nContext, type Lang } from '../src/i18n';

function render(node: ReactNode, lang: Lang = 'zh') {
  return renderToStaticMarkup(h(I18nContext.Provider, {value:lang}, node));
}
const task: DispatchTask = {
  id:'0123456789abcdef'.repeat(2), kind:'review', state:'review', createdAt:1797000000000,
  input:'sensitive brief',artifact:'<script>test</script>',artifactSha256:'1'.repeat(64),
  provider:'Example',slot:'Review',model:'demo',events:[{state:'verifying',at:1797000000100}],
};
const detail = (overrides: Partial<DispatchTask> = {}) =>
  render(h(JobDetail,{task:{...task,...overrides},disabled:false,decide:vi.fn(),compose:vi.fn()}));

it('does not expose desktop commands in the browser', () => {
  const view = (desktop: boolean, page: 'routing'|'queue'='routing') => render(h(Workspace, {
    page, desktop, setPage:vi.fn(), lang:'zh', issue:false, diagnose:vi.fn(), children:null,
    mac:false, notice:null,
  }));
  const sidebar = view(true).match(/<nav .*?<\/nav>/)?.[0] ?? '';
  expect([...sidebar.matchAll(/data-page="([^"]+)"/g)].map(match => match[1]))
    .toEqual(['ecosystem','routing','upstreams','inspector','home','settings']);
  expect(view(false)).not.toMatch(/data-page="(?:home|dispatch|dispatch-pool|queue)"/);
  expect(view(true)).not.toContain('data-page="queue"');
  expect(view(true,'queue')).toContain('data-page="dispatch-pool"');
  expect(view(true,'queue')).toContain('data-page="home" aria-current="page"');
  expect(view(true,'queue')).toContain('data-home-action="commands"');
  expect(view(true,'queue')).not.toContain('data-page="dispatch-tools"');
  expect(view(false)).toContain('data-page="routing"');
});

const policy = {version:1 as const, enabled:true, api:true, agents:true, configured:false};
const last = {source:'cli' as const, agent:'claude', verifiedAt:Date.now(), stale:false};
const panel = (props: Partial<Parameters<typeof PanelContent>[0]> = {}, lang: Lang = 'zh') =>
  render(h(PanelContent, {view:'main',policy,receipt:{},waiting:0,busy:false,action:vi.fn(),...props}),lang);

it('renders Agent Dispatch as a 3-tab full workspace with CLI reference modal trigger', () => {
  const onRouting = render(h(Workspace,{page:'routing',desktop:true,setPage:vi.fn(),lang:'zh',issue:false,
    diagnose:vi.fn(),children:null,mac:false,notice:null}));
  expect(onRouting).toContain('data-page="home"');
  expect(onRouting).not.toMatch(/data-page="home"[^>]*aria-haspopup="dialog"/);
  expect(onRouting).toContain('data-page="routing" aria-current="page"');
  const onHome = render(h(Workspace,{page:'home',desktop:true,setPage:vi.fn(),lang:'zh',issue:false,
    diagnose:vi.fn(),children:null,mac:false,notice:null}));
  expect(onHome).toContain('data-page="home" aria-current="page"');
  expect(onHome).toContain('data-section-page="home" aria-current="page"');
  expect(onHome).toContain('data-section-page="dispatch-pool"');
  expect(onHome).toContain('data-section-page="queue"');
  expect(onHome).toContain('data-home-action="commands"');
  expect(onHome).not.toContain('data-section-page="dispatch-tools"');
  expect(onHome).not.toContain('data-section-page="dispatch"');
});

it.each(['zh','en'] as const)('keeps only the master control visible and never treats enabled as verified in %s', lang => {
  const first = panel({},lang);
  expect(first.match(/role="switch"/g)).toHaveLength(1);
  expect(first).toContain('data-verify="begin"');
  expect(first).not.toMatch(/data-verified|data-access=|agent-dispatch init|data-home-action="create"/);
  const day = panel({receipt:{last}},lang);
  expect(day).toContain('data-verified="cli"');
  expect(day).not.toContain('data-verify="begin"');
  expect(panel({receipt:{last:{...last,stale:true}}},lang)).not.toContain('data-verified');
  expect(panel({receipt:{last:{...last,source:'mcp'}}},lang)).toContain('data-verified="mcp"');
  expect(panel({receipt:{last},policy:undefined},lang)).not.toContain('data-verified');
  expect(panel({view:'scope'},lang).match(/role="switch"/g)).toHaveLength(2);
  expect(panel({view:'scope'},lang)).toContain(lang==='zh'?'项目':'project');
  expect(panel({view:'more'},lang)).toContain('data-home-action="create"');
  expect(panel({view:'more'},lang)).toContain('data-home-action="example"');
});
it('does not misreport old verification while waiting, paused or offline', () => {
  const pending={code:'1'.repeat(24),expiresAt:Date.now()+50000};
  const page=panel({receipt:{last,pending}});
  expect(page).toContain('data-verify="cancel"');
  expect(page).not.toMatch(/data-verified|Claude Code/);
  expect(panel({policy:{...policy,enabled:false},receipt:{last}})).not.toContain('data-verified');
  expect(panel({receipt:undefined})).not.toContain('data-verified');
  expect(panel({waiting:56})).toContain('56');
  expect(panel({waiting:0})).not.toContain('data-waiting="true"');
  expect(render(h(TaskRow,{task,open:vi.fn()}),'en')).toContain('Review text');
});
it.each([true,false])('gives only bounded, non-executing checks to the caller', zh => {
  const code='abcdef0123456789abcdef01';
  const prompt=verificationPrompt(code,zh);
  expect(prompt).toContain('agent-dispatch verify '+code);
  expect(prompt).toContain('dispatch_verify');
  expect(prompt).not.toMatch(/install|ask --|init --|token=|https?:|\/Users\//);
  expect(()=>verificationPrompt('bad input',zh)).toThrow();
});

it('shows original text only in detail, escapes untrusted output and localizes the timeline', () => {
  const html = detail();
  expect(html).toContain(task.input);
  expect(html).toContain('&lt;script&gt;');
  expect(html).not.toContain('<script>');
  expect(html).toContain('校验中');
  expect(html).toContain('data-queue="accept"');
  expect(html).toContain('data-queue="reject"');
  expect(detail({artifactSha256:undefined})).not.toContain('data-queue="accept"');
});

it('offers cancellation only while waiting and never suggests automatic replay', () => {
  expect(detail({state:'pending'})).toContain('data-queue="cancel"');
  for (const state of ['running','verifying','accepted','failed','cancelled','uncertain']) {
    const html = detail({state});
    expect(html).not.toContain('data-queue="cancel"');
    expect(html).not.toContain('data-queue="accept"');
    if (state === 'uncertain') expect(html).not.toContain('data-queue="draft"');
  }
});


it('explains where to paste, distinguishes dismissal from pausing and lets users prepare limits before resuming', () => {
  const first = panel();
  expect(first).toContain('粘贴');
  expect(first).toContain('对话');
  expect(first).toContain('收起面板');
  expect(first).toContain('暂停');
  const paused={...policy,enabled:false};
  const scope=panel({view:'scope',policy:paused});
  expect(scope).toContain('恢复');
  expect(scope).toContain('模型 API 直调');
  expect(scope).not.toContain('disabled=""');
  const day=panel({receipt:{last}});
  expect(day).toContain('Claude Code');
  expect(day).toContain('本机连接');
  expect(day).not.toMatch(/MCP|CLI/);
  expect(first).not.toMatch(/MCP|CLI/);
  expect(day).toContain('自报');
});
