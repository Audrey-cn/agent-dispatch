import { useLayoutEffect, useRef, type ReactNode } from 'react';
import {
  Activity, ArrowLeft, Cable, Check, ChevronRight, Import, Plug, Sparkles, Waypoints, Workflow, type LucideIcon,
} from 'lucide-react';
import portrait from '../../../../../docs/assets/dispatch.jpg';
import { MirageLogo } from './MirageLogo';
import { Research } from './Research';
import { useI18n } from '../i18n';
import type { Guide, GuideAction, ModelProgress } from '../onboarding';
import './welcome.css';

type Props = {
  guide: Guide;
  dispatch: boolean;
  progress: ModelProgress;
  setLang: (lang:'zh'|'en') => void;
  action: (action: GuideAction) => void;
};

function Sheet({children, pause}: {children: ReactNode; pause: () => void}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    el.querySelector('h1')?.focus({preventScroll:true});
    return () => el.close();
  }, []);
  return <dialog ref={dialog} className="setup-sheet" aria-labelledby="setup-title"
    onCancel={event => { event.preventDefault(); pause(); }}
    onClick={event => { if (event.target === event.currentTarget) pause(); }}>
    {children}
  </dialog>;
}

export default function WelcomeModal({guide, dispatch, setLang, progress, action}: Props) {
  const {lang} = useI18n();
  const zh = lang === 'zh';
  const L = (cn:string, en:string) => zh ? cn : en;
  const {mode,path} = guide;
  const pause = () => action('later');
  const row = (key:GuideAction, Icon:LucideIcon, title:string, note:string) =>
    <button type="button" data-guide={key} className="setup-choice" onClick={() => action(key)}>
      <span className="setup-tile"><Icon size={22} strokeWidth={1.8} /></span>
      <span><strong>{title}</strong><small>{note}</small></span><ChevronRight size={17} />
    </button>;
  const ready = mode === 'ready' && progress.slot;
  if (mode === 'minimized' || (mode === 'ready' && !ready)) {
    const label = path === 'welcome' ? L('继续设置','Resume setup')
      : path === 'dispatch' ? L('继续接入 Agent','Continue Agent setup')
      : path === 'import' ? L('继续导入','Continue import')
      : progress.step === 'ready' ? L('模型已配置 · 下一步','Model configured · Next')
      : progress.step === 'repair' ? L('核对供应商','Review provider')
      : progress.step === 'slot' ? L('继续选择模型','Continue model setup')
      : L('继续添加供应商','Continue provider setup');
    return <aside className="setup-resume" data-path={path} aria-label={L('新手导览','Quick guide')}>
      <button data-guide="resume" data-path={path} onClick={() => action('resume')}><Sparkles size={15}/>{label}</button>
      <button data-guide="skip" onClick={() => action('skip')}>{L('跳过引导','Skip setup')}</button>
    </aside>;
  }
  if (ready) {
    const returning = path === 'dispatch-models';
    return <Sheet key="ready" pause={pause}>
      <div data-guide="ready">
        <header className="setup-step">
          <button data-guide="back" onClick={() => action('back')}><ArrowLeft size={17}/>{L('返回','Back')}</button>
          {returning ? L('为派工添加模型','Add a model for Dispatch') : L('使用自己的模型','Use your own model')}
        </header>
        <div className="setup-body">
          <span className="setup-done"><Check size={25}/></span>
          <h1 id="setup-title" tabIndex={-1}>{L('模型已配置','Model configured')}</h1>
          <p>{returning ? L('返回派工后，再选择项目可用的模型、任务和额度。','Return to Dispatch to choose a model, tasks and limits for your project.')
            : L('可直接使用本机 API，也可以接入客户端。','Use the local API directly or connect a client.')}</p>
          <div className="setup-model">
            <strong>{ready.displayName || ready.slotId}</strong>
            <span>{ready.targets[0]?.model}</span>
            <button data-guide="test" onClick={() => action('test')}><Activity size={15}/>{L('测试路由…','Test route…')}</button>
          </div>
          <small>{L('测试需另行确认，可能消耗供应商额度。','Testing requires confirmation and may use provider credits.')}</small>
          {!returning && <div className="setup-choices">
            {row('clients', Plug, L('接入客户端','Connect a client'), L('查看将要变更的配置和恢复方式。','Review proposed changes and how to undo them.'))}
            {row('api', Cable, L('使用本机 API','Use the local API'), L('查看服务地址，管理独立密钥。','View the endpoint and manage individual keys.'))}
          </div>}
        </div>
        <footer>
          {returning ? <button data-guide="later" onClick={pause}>{L('稍后继续','Continue later')}</button>
            : <small>{L('接入客户端是可选操作。','Connecting a client is optional.')}</small>}
          <button className="setup-primary" data-guide={returning ? 'return-dispatch':'finish'}
            onClick={() => action(returning ? 'return-dispatch':'finish')}>
            {returning ? L('返回 Agent 派工','Return to Agent Dispatch') : L('进入工作区','Open workspace')}
          </button>
        </footer>
      </div>
    </Sheet>;
  }
  if (mode !== 'modal') return null;
  return <Sheet key="welcome" pause={pause}>
    <div data-guide="welcome">
      <header className="setup-hero">
        <div style={{backgroundImage:'url("'+portrait+'")'}} aria-hidden="true"/>
        <MirageLogo size={47}/>
        <h1 id="setup-title" tabIndex={-1}>{L('欢迎使用 Mirage','Welcome to Mirage')}</h1>
        <button data-guide="lang" onClick={() => setLang(zh ? 'en' : 'zh')}>{zh ? 'English' : '简体中文'}</button>
      </header>
      <div className="setup-body">
        <h2>{L('你想先做什么？','What would you like to do first?')}</h2>
        <div className="setup-choices">
          {row('models', Waypoints, L('在客户端里用自己的模型','Use your own models in a client'),
            L('在 Claude Code、Codex 等客户端切换模型，或直接使用本机 API。','Switch models in Claude Code, Codex and other clients, or use the local API.'))}
          {dispatch && row('dispatch', Workflow, L('让 Agent 在对话里派工','Delegate work from your agent'),
            L('勾选模型与本机 Agent 组建独立调度池，一句提示词接入任意桌面或 CLI Agent。','Check models and local agents into an independent dispatch pool, then connect any agent in one prompt.'))}
        </div>
        <button data-guide="import" className="setup-import" onClick={() => action('import')}>
          <Import size={16}/>{L('导入已有配置','Import existing settings')}
        </button>
        {guide.fresh && <Research surface="welcome"/>}
      </div>
      <footer>
        <small>{dispatch ? L('两项功能可以单独使用，随时能在设置中继续。','Use either feature independently. Resume anytime in Settings.')
          : L('随时能在设置中继续。','Resume anytime in Settings.')}</small>
        <button className="setup-later" data-guide="later" onClick={pause}>{L('稍后设置','Set up later')}</button>
      </footer>
    </div>
  </Sheet>;
}
