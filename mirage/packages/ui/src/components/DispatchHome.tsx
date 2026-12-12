import { useEffect, useState } from 'react';
import { ArrowRight, ArrowUpRight, Braces, ChevronRight, Cpu, FileCheck2, Inbox, Plus, RefreshCw, Route, Sparkles } from 'lucide-react';
import type { DispatchAPI, DispatchFilter, DispatchKind, DispatchStats, DispatchTask, MirageAdminClient, UsageStats } from '../api/client';
import { useLang } from '../i18n';
import type { Page } from './Workspace';
import { TaskRow, useDispatchRevision } from './TaskRows';

interface HomeActions {
  compose: (kind?: DispatchKind, text?: string) => void;
  showQueue: (id?: string, filter?: DispatchFilter) => void;
  navigate: (page: Page) => void;
}
interface Snapshot {
  tasks?: DispatchTask[];
  waiting?: number;
  today?: DispatchStats;
  usage?: UsageStats;
  routeCount?: number;
}
export function HomeView({ snapshot, loading, reload, compose, showQueue, navigate }: HomeActions & {
  snapshot: Snapshot; loading: boolean; reload: () => void;
}) {
  const zh = useLang() === 'zh';
  const t = (cn: string, en: string) => zh ? cn : en;
  const { tasks, waiting, today, usage, routeCount } = snapshot;
  const number = (n?: number) => n === undefined ? '—' : n.toLocaleString(zh ? 'zh-CN' : 'en-US');
  const reports = () => navigate('inspector');
  const openJobs = () => showQueue();
  const hasWaiting = !!waiting;
  const canRun = !!today;
  const heading = hasWaiting
    ? t(`有 ${number(waiting)} 项任务待验收`, waiting === 1 ? 'One task needs review' : `${number(waiting)} tasks need review`)
    : t('今天要完成什么？', 'What’s next?');
  const actions = [
    {label: t('模型任务', 'Model tasks'), icon: Sparkles, subtitle: routeCount
      ? t(`${routeCount} 条可选主路`, `${routeCount} eligible routes`)
      : t('配置模型路由', 'Configure routes'), open: () => routeCount ? compose('prompt') : navigate('routing')},
    {label: t('本机工具', 'Local tools'), icon: Cpu, subtitle: t('离线可用 · 非空行计数、规范化 JSON', 'Offline · Count lines or format JSON'), open: () => compose('count')},
    {label: t('文本审阅', 'Text review'), icon: FileCheck2, subtitle: t('对照原文验收建议', 'Compare feedback with your input'), open: () => compose('review')},
  ];
  return (
    <div className="dispatch-home" data-home={loading ? 'loading' : 'ready'}>
      <section className="home-intro">
        <div>
          <span className="dispatch-wordmark" lang="en"><i aria-hidden="true"/>AGENT DISPATCH</span>
          <h2>{heading}</h2>
        </div>
        <div className="hero-actions">
          <button type="button" className="secondary-button" data-home-action="queue"
            onClick={() => showQueue(undefined, hasWaiting ? 'review' : 'all')}>
            {hasWaiting ? t('前往验收','Review now') : t('执行与验收','Tasks & review')}<ArrowRight size={14}/>
          </button>
          <button type="button" className="primary-button" data-home-action="create" onClick={() => compose()}>
            <Plus size={16}/>{t('新建任务','New task')}
          </button>
        </div>
      </section>
      {!loading && (!canRun || !today || waiting === undefined || !tasks) &&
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
      <div className="home-panes">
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
        <section className="job-panel home-tools">
          <header><h3>{t('执行方式','Execution options')}</h3>
            <button type="button" data-home-action="tools" onClick={() => navigate('dispatch-tools')}><Route size={14}/>{t('调度工具','Dispatch tools')}</button></header>
          {actions.map(({icon: Icon, label, subtitle, open}) => <button type="button" className="job-row" key={label} onClick={open}>
            <span className="job-symbol"><Icon size={17}/></span>
            <span className="job-description"><strong>{label}</strong><small>{subtitle}</small></span>
            <ChevronRight size={15}/>
          </button>)}
        </section>
      </div>
    </div>
  );
}

export default function DispatchHome({api, client, online, lastRequest, ...actions}: HomeActions & {
  api: DispatchAPI; client: MirageAdminClient | null; online: boolean; lastRequest?: string;
}) {
  const [snapshot,setSnapshot] = useState<Snapshot>({});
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
    void api.overview().then(data => {
      if (current) setSnapshot(data);
    }, () => {
      if (current) setSnapshot({});
    }).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [api,revision]);
  return <HomeView {...actions} snapshot={{...snapshot,usage}} loading={loading} reload={refresh}/>;
}
