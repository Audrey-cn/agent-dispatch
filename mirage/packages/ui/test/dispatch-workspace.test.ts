import { createElement as h, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { DispatchTask } from '../src/api/client';
import { HomeView } from '../src/components/DispatchHome';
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
  expect(view(false)).not.toMatch(/data-page="(?:home|dispatch|queue|dispatch-tools)"/);
  expect(view(true)).not.toContain('data-page="queue"');
  expect(view(true,'queue')).toContain('data-page="dispatch-tools"');
  expect(view(true,'queue')).toContain('data-page="home" aria-current="page"');
  expect(view(true,'queue')).toContain('data-page="dispatch"');
  expect(view(false)).toContain('data-page="routing"');
});

it('shows an example only for an empty queue and never renders task input on the overview', () => {
  const args = {loading:false, compose:vi.fn(),showQueue:vi.fn(),navigate:vi.fn(),reload:vi.fn()};
  expect(render(h(HomeView,{...args,snapshot:{tasks:[],waiting:0}}))).toContain('data-home-action="example"');
  expect(render(h(HomeView,{...args,snapshot:{}}))).not.toContain('data-home-action="example"');
  const page = render(h(HomeView,{...args,snapshot:{waiting:56,tasks:[task]}}));
  expect(page).toContain('56 项任务待验收');
  expect(page).not.toContain(task.input);
  expect(page).not.toContain('script&gt;');
  expect(render(h(TaskRow,{task,open:vi.fn()}),'en')).toContain('Review text');
  expect(args.compose).not.toHaveBeenCalled();
});

it.each(['zh','en'] as const)('distinguishes trying a sample from running it on device in %s', lang => {
  const props = {loading:false,compose:vi.fn(),showQueue:vi.fn(),navigate:vi.fn(),reload:vi.fn()};
  const home = (tasks: DispatchTask[]) => render(h(HomeView,{...props,snapshot:{waiting:0,tasks}}),lang);
  expect(home([])).toContain(lang === 'zh' ? '无需模型' : 'No model needed');
  expect(home([])).toContain(lang === 'zh' ? '本机运行' : 'Run locally');
  expect(home([task])).not.toContain('data-home-action="example"');
  expect(home([task])).toContain(lang === 'zh' ? '离线可用' : 'Offline');
  expect(props.compose).not.toHaveBeenCalled();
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

it('separates headless CLI access from the desktop controls and never runs a job on mount', () => {
  const compose = vi.fn();
  const panel=render(h(HomeView,{loading:false,compose,showQueue:vi.fn(),navigate:vi.fn(),reload:vi.fn(),
    snapshot:{tasks:[],waiting:0,runtime:{available:true,routes:[],dispatchAPI:false,dispatchClaude:true}}}));
  expect(panel).toContain('agent-dispatch access-status');
  expect(panel).toContain('data-dispatch-connect');
  expect(panel).toContain('agent-dispatch mcp-config --type count --type json');
  expect(panel).toContain('agent-dispatch --version');
  expect(panel).toContain('data-headless-state="unknown"');
  expect(panel).toContain('data-home-action="manual-access"');
  expect(panel).toMatch(/data-access="dispatchAPI"[^>]*aria-checked="false"/);
  expect(panel).toMatch(/data-access="dispatchClaude"[^>]*aria-checked="true"/);
  expect(panel).not.toContain('data-dispatch="input"');
  expect(compose).not.toHaveBeenCalled();
});

it.each(['zh','en'] as const)('explains client requests, project pools and gateway use before opening manual tests in %s', lang => {
  const view = render(h(HomeView, {loading:false,compose:vi.fn(),showQueue:vi.fn(),navigate:vi.fn(),reload:vi.fn(),
    snapshot:{tasks:[],waiting:0,routeCount:1}}), lang);
  const [visible, manual] = view.split('<details');
  expect(visible).toContain(lang === 'zh' ? '不会自动转成任务' : 'never become jobs automatically');
  expect(visible).toContain(lang === 'zh' ? '不会自动切换额度池' : 'within each task’s authorized pool');
  expect(visible).toContain(lang === 'zh' ? '不计入网关统计' : 'bypass gateway tracking');
  expect(visible).toContain(lang === 'zh' ? '可能共用额度' : 'may share the same account quota');
  expect(visible).toContain(lang === 'zh' ? '协同或备援规则可能增加调用次数' : 'orchestration or failover can add model calls');
  expect(manual.split('</summary>')[0]).toContain(lang === 'zh' ? '共用网关预算' : 'Shared gateway budget');
  expect(manual).toContain(lang === 'zh' ? '模型编排' : 'Model orchestration');
  expect(manual).toContain(lang === 'zh' ? '1 条固定路由' : '1 pinned route.');
});
