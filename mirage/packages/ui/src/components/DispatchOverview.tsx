import { DispatchQualityPanel } from './DispatchQualityPanel';
import { useEffect, useState, type ReactNode } from 'react';
import { ChevronRight, Workflow } from 'lucide-react';
import { useI18n } from '../i18n';
import type { DispatchStats, StatsPeriod, UsageStats } from '../api/client';

// Task inventory and gateway traffic have different denominators. Model calls here
// are a subset of the parent overview, never a second source of token totals.
export function DispatchOverview({ period, stats, limited }: {
  period: StatsPeriod;
  stats: UsageStats;
  limited: boolean;
}) {
  const api = typeof window === 'undefined' ? undefined : window.mirageDesktop?.dispatch;
  const [data, setData] = useState<{period: StatsPeriod; jobs: DispatchStats | null}>();
  useEffect(() => {
    if (!api?.stats) return;
    let active = true;
    let request = 0;
    const refresh = () => {
      const id = ++request;
      void api.stats(period).then(
        jobs => { if (active && id === request) setData({period, jobs}); },
        () => { if (active && id === request) setData({period, jobs: null}); },
      );
    };
    void refresh();
    const unsubscribe = api.onChange?.(refresh);
    window.addEventListener('focus', refresh);
    return () => { active = false; unsubscribe?.(); window.removeEventListener('focus', refresh); };
  }, [api, period]);
  if (!api?.stats) return null;
  return <DispatchFigures jobs={data?.period === period ? data.jobs : undefined}
    usage={limited ? undefined : stats} quality={<DispatchQualityPanel key={period} period={period} api={api}/>} />;
}

export function DispatchFigures({ jobs, usage, quality }: {
  quality?: ReactNode;
  jobs: DispatchStats | null | undefined;
  usage?: Pick<UsageStats,'dispatchRequests' | 'dispatchTokens' | 'dispatchUnknownUsage'>;
}) {
  const zh = useI18n().lang === 'zh';
  const L = (cn: string, en: string) => zh ? cn : en;
  const n = (value: number) => value.toLocaleString(zh ? 'zh-CN' : 'en-US');
  const [open,setOpen] = useState(false);
  const requests = usage?.dispatchRequests ?? 0;
  const missing = usage?.dispatchUnknownUsage ?? 0;
  const tokens = missing && missing >= requests ? '—' : n(usage?.dispatchTokens ?? 0);
  return (
    <details onToggle={e=>setOpen(e.currentTarget.open)} className="dispatch-figures" data-dispatch-stats={jobs ? 'ready' : jobs === null ? 'error' : 'loading'}>
      <summary>
        <strong><Workflow size={15} />{L('任务调度', 'Dispatch')}</strong>
        {jobs ? <>
          <span>{L('任务 ', 'Tasks ')}<b>{n(jobs.total)}</b></span>
          <span>{L('已通过 ', 'Accepted ')}<b>{n(jobs.accepted)}</b></span>
          <span>{L('待验收 ', 'In review ')}<b>{n(jobs.review)}</b></span>
        </> : <span>{jobs === null ? L('任务统计不可用', 'Task counts unavailable') : '…'}</span>}
        <span>{L('网关请求 ', 'Gateway requests ')}<b>{usage ? n(requests) : '—'}</b></span>
        <ChevronRight size={15} />
      </summary>
      <div className="dispatch-breakdown">
        {jobs && <>
          <div><b>{L('本机工具', 'Local tools')}</b>
            <span>{L('非空行计数 ', 'Count lines ')}{n(jobs.count)} · JSON {n(jobs.json)}</span></div>
          <div><b>{L('模型任务', 'Model tasks')}</b>
            <span>{L('自定义 ', 'Custom ')}{n(jobs.prompt)} · {L('摘要 ', 'Summaries ')}{n(jobs.summarize)}
              {' · '}{L('审阅 ', 'Reviews ')}{n(jobs.reviewText)}</span></div>
          <div><b>{L('其余状态', 'Other states')}</b>
            <span>{L('等待 ', 'Pending ')}{n(jobs.pending)} · {L('运行 ', 'Running ')}{n(jobs.running)}
              {' · '}{L('待核实 ', 'Uncertain ')}{n(jobs.uncertain)} · {L('其他 ', 'Other ')}{n(jobs.other)}</span></div>
        </>}
        <div><b>{L('调度用量', 'Dispatch usage')}</b>
          <span>{usage ? tokens + ' tokens' : L('累计用量不可用', 'Usage unavailable')}
            {usage && missing > 0 && L(' · ' + n(missing) + ' 次用量未知', ' · ' + n(missing) + ' unknown')}</span></div>
        <p>{L('仅统计所选周期内创建的桌面任务，显示当前验收状态。调度请求与 Token 已计入上方网关总量。',
          'Desktop tasks created in this period, grouped by current status. Dispatch requests and tokens are included in the gateway totals above.')}</p>
      </div>
      {open && quality}
    </details>
  );
}
