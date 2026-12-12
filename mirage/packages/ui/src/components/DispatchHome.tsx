import { useEffect, useState } from 'react';
import { ArrowRight, ArrowUpRight, Braces, Check, Cloud, Copy, Cpu, Inbox, RefreshCw, Route, Terminal } from 'lucide-react';
import type { DesktopPrefs, DispatchAPI, DispatchFilter, DispatchKind, DispatchStats, DispatchTask, MirageAdminClient, UsageStats } from '../api/client';
import { useLang } from '../i18n';
import type { Page } from './Workspace';
import { TaskRow, useDispatchRevision } from './TaskRows';

interface HomeActions {
  compose: (kind?: DispatchKind, text?: string) => void;
  showQueue: (id?: string, filter?: DispatchFilter) => void;
  navigate: (page: Page) => void;
}
type Access = 'dispatchAPI' | 'dispatchClaude';
interface Snapshot {
  runtime?: Awaited<ReturnType<DispatchAPI['status']>>;
  tasks?: DispatchTask[];
  waiting?: number;
  today?: DispatchStats;
  usage?: UsageStats;
  routeCount?: number;
}
export function HomeView({ snapshot, loading, reload, compose, showQueue, navigate, changeAccess, saving, saveFailed }: HomeActions & {
  snapshot: Snapshot; loading: boolean; reload: () => void;
  changeAccess?: (key: Access, next: boolean) => void; saving?: boolean; saveFailed?: boolean;
}) {
  const zh = useLang() === 'zh';
  const t = (cn: string, en: string) => zh ? cn : en;
  const { tasks, waiting, today, usage, routeCount, runtime } = snapshot;
  const [copied, setCopied] = useState<'yes' | 'no'>();
  const command = 'agent-dispatch --help';
  const number = (n?: number) => n === undefined ? '—' : n.toLocaleString(zh ? 'zh-CN' : 'en-US');
  const reports = () => navigate('inspector');
  const openJobs = () => showQueue();
  const hasWaiting = !!waiting;
  const canRun = !!today;
  const executors = [
    {key:'dispatchAPI', icon:Cloud, name:t('模型 API','Model API'), note:routeCount
      ? t('提交前确认模型与路由。','Review models and rates before sending via Mirage.')
      : t('配置模型路由后可用。','Configure a model route to use this.')},
    {key:'dispatchClaude', icon:Terminal, name:'Claude Code', note:!runtime?.claudeAvailable
      ? t('未检测到可用的本机命令行工具。','No compatible local CLI detected.')
      : t('允许调用本机命令行执行任务。','Run approved tasks via the local Claude Code CLI.')},
  ] as const;
  return (
    <div className="dispatch-home" data-home={loading ? 'loading' : 'ready'}>
      <section className="dispatch-headless">
        <div className="headless-copy">
          <span className="dispatch-wordmark" lang="en"><i aria-hidden="true"/>AGENT DISPATCH</span>
          <h2>{t('从 Agent 或终端发起任务','Start from an agent or terminal')}</h2>
          <p>{t('独立命令行可在 Mirage 关闭时运行，使用自己的项目配置和任务队列。','The standalone CLI runs without Mirage and uses its own project settings and queue.')}</p>
        </div>
        <div className="headless-actions">
          <button className="dispatch-command" type="button" aria-label={t('复制帮助命令','Copy help command')}
            data-home-action="copy" onClick={async () => {
              try { await navigator.clipboard.writeText(command); setCopied('yes'); }
              catch { setCopied('no'); }
            }}>
            <code>{command}</code>{copied === 'yes' ? <Check size={14}/> : <Copy size={14}/>}
          </button>
          <div><small role="status">{copied === 'yes' ? t('已复制','Copied') : copied === 'no' ? t('请手动复制','Copy manually') : t('需单独安装 CLI','Separate CLI required')}</small>
            <button type="button" data-home-action="tools" onClick={() => navigate('dispatch-tools')}>{t('命令与演练','CLI & demos')}<ArrowRight size={13}/></button>
          </div>
        </div>
      </section>
      <section className="job-panel dispatch-access">
        <header>
          <h3>{t('桌面端执行权限','Desktop executors')}</h3>
          <button type="button" onClick={() => navigate('routing')}><Route size={14}/>
            {routeCount ? t(number(routeCount) + ' 条模型路由', number(routeCount) + ' routes') : t('配置路由','Configure routes')}</button>
        </header>
        <p>{t('只影响从本窗口新建的任务。关闭后不影响正在执行的任务或外部调用。','Applies to new desktop tasks only. Running jobs and external requests are unaffected.')}</p>
        <div className="executor-grid">
          {executors.map(({key,icon:Icon,name,note}) => <div key={key}>
            <span className="job-symbol"><Icon size={16}/></span>
            <div className="job-description"><strong>{name}</strong><small>{note}</small></div>
            {runtime ? <button type="button" role="switch" className="executor-switch" data-access={key}
              disabled={saving || !changeAccess} aria-label={name} aria-checked={runtime[key] !== false}
              onClick={() => changeAccess?.(key, runtime[key] === false)} /> : <span>—</span>}
          </div>)}
        </div>
        {saveFailed && <p role="alert">{t('保存失败，执行权限未更改。请重试。','Could not save permissions. Try again.')}</p>}
      </section>
      <div className="desktop-activity">
        <h3>{t('桌面任务与网关','Desktop tasks & gateway')}</h3>
        <button type="button" data-home-action="queue" onClick={() => showQueue(undefined, hasWaiting ? 'review' : 'all')}>
          {hasWaiting ? t(number(waiting) + ' 项任务待验收', number(waiting) + ' pending review') : t('任务与验收','Tasks & review')}<ArrowRight size={14}/>
        </button>
      </div>
      {!loading && (!canRun || !runtime?.available || waiting === undefined || !tasks) &&
        <div className="job-notice" role="status">
          {!canRun ? t('调度服务暂不可用。', 'Dispatch unavailable.') : t('部分数据暂不可用。', 'Some data is unavailable.')}
          <button className="text-button" type="button" onClick={reload}><RefreshCw size={13}/>{t('刷新','Refresh')}</button>
        </div>}
      <div className="home-metrics" aria-label={t('任务与网关用量','Tasks and gateway usage')}>
        <button type="button" onClick={openJobs}><span>{t('今日任务','Tasks today')}</span>
          <strong>{number(today?.total)}</strong>
          <small>{t('已通过 ', 'Accepted ')}{number(today?.accepted)}</small></button>
        <button type="button" onClick={() => showQueue(undefined,'review')}><span>{t('待验收','In review')}</span>
          <strong data-waiting={hasWaiting}>{number(waiting)}</strong>
          <small>{t('全部日期','All dates')}</small></button>
        <button type="button" onClick={reports}><span>{t('今日网关请求','Requests today')}</span>
          <strong>{number(usage?.requests)}</strong>
          <small>{t('其中调度 ', 'From Dispatch ')}{number(usage ? usage.dispatchRequests ?? 0 : undefined)}</small></button>
        <button type="button" onClick={reports}><span>{t('今日 Token','Tokens today')}</span>
          <strong>{usage && usage.dispatchUnknownUsage === usage.requests && usage.requests > 0 ? '—' : number(usage?.totalTokens)}</strong>
          <small>{usage?.dispatchUnknownUsage || usage?.partialUsageRequests ? t('部分用量未知', 'Usage incomplete') :
            t('输入 ', 'In ') + number(usage?.promptTokens) + t(' · 输出 ', ' · Out ') + number(usage?.completionTokens)}</small></button>
      </div>
      <div className="desktop-recent">
        <section className="job-panel">
          <header><h3>{t('最近任务','Recent tasks')}</h3>
            <button type="button" onClick={openJobs}>{t('查看全部','See all')}<ArrowUpRight size={14}/></button></header>
          {tasks?.length ? tasks.slice(0,4).map(task => <TaskRow key={task.id} task={task} open={() => showQueue(task.id)}/>) :
            <div className="job-empty"><Inbox size={25}/><strong>{tasks ? t('还没有任务','No tasks yet') :
              loading ? t('正在加载…','Loading…') : t('记录暂不可用','History unavailable')}</strong>
              {tasks && <small>{t('点击「本机运行」后才会保存任务。', 'Select “Run locally” to save the task.')}</small>}
              {tasks && <button data-home-action="example" type="button" onClick={() => compose('json', '{\n  "status": "ready",\n  "items": [3, 2, 1]\n}')}>
                <Braces size={14}/>{t('试用 JSON 示例 · 无需模型','Try JSON sample · No model needed')}</button>}
            </div>}
        </section>
        <button type="button" className="offline-tools-link" onClick={() => compose('count')}>
          <Cpu size={14}/>{t('本机工具 · 离线可用','Local tools · Offline')}<ArrowUpRight size={13}/>
        </button>
      </div>
    </div>
  );
}

export default function DispatchHome({api, client, online, lastRequest, ...actions}: HomeActions & {
  api: DispatchAPI; client: MirageAdminClient | null; online: boolean; lastRequest?: string;
}) {
  const [snapshot,setSnapshot] = useState<Snapshot>({});
  const [policy, setPolicy] = useState<Pick<DesktopPrefs, Access>>();
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const changeAccess = async (key:Access, next:boolean) => {
    if (!window.mirageDesktop?.setPrefs || saving) return;
    setSaving(true);
    setSaveFailed(false);
    try {
      const saved = await window.mirageDesktop.setPrefs({[key]:next});
      if (saved[key] !== next) throw Error();
      setPolicy({dispatchAPI:saved.dispatchAPI,dispatchClaude:saved.dispatchClaude});
    } catch { setSaveFailed(true); }
    finally { setSaving(false); }
  };
  const [loading,setLoading] = useState(true);
  const [usage,setUsage] = useState<UsageStats>();
  const [revision, refresh] = useDispatchRevision(api);
  // The gateway handshake and the queue initialize independently. Connection
  // updates must not restart local workers before the first reads complete.
  useEffect(() => {
    let current = true;
    if (client && online) void client.stats('day').then(data => {
      if (current) setUsage(data);
    }, () => { if (current) setUsage(undefined); });
    else setUsage(undefined);
    return () => { current = false; };
  }, [client,online,revision,lastRequest]);
  useEffect(() => {
    let current = true;
    setLoading(true);
    void Promise.allSettled([api.overview(),api.status()]).then(([summary,status]) => {
      if (!current) return;
      const runtime = status.status === 'fulfilled' ? status.value : undefined;
      setSnapshot({...(summary.status === 'fulfilled' ? summary.value : {}),runtime});
      setLoading(false);
    });
    return () => { current = false; };
  }, [api,revision]);
  const runtime = snapshot.runtime && {...snapshot.runtime,...policy};
  return <HomeView {...actions} snapshot={{...snapshot,runtime,usage}} loading={loading} reload={refresh}
    saving={saving} saveFailed={saveFailed} changeAccess={window.mirageDesktop?.setPrefs ? changeAccess : undefined}/>;
}
