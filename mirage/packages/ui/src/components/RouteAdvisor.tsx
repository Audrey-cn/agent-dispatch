import { useEffect, useState } from 'react';
import { ChevronRight, ListFilter, ArrowUpRight } from 'lucide-react';
import type { DispatchAPI, DispatchQuality, DispatchRoute } from '../api/client';
import { advise, minimumOutcomes, poolOf, type Strategy } from '../dispatch-advice';
import { useLang } from '../i18n';
import './route-advisor.css';

type Props = {
  api: DispatchAPI; routes: DispatchRoute[]; kind: DispatchQuality['kind'];
  executor: DispatchQuality['executor']; bytes: number; disabled: boolean;
  onChoose: (route: DispatchRoute) => void;
};

export function RouteAdvisor({api, routes, kind, executor, bytes, disabled, onChoose}: Props) {
  const zh = useLang() === 'zh';
  const t = (cn:string,en:string) => zh ? cn : en;
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<string[]>([]);
  const [strategy, setStrategy] = useState<Strategy>('quality');
  const [data, setData] = useState<DispatchQuality[] | null>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!open) return;
    let current = true;
    setData(undefined);
    void api.quality('month').then(rows => { if (current) setData(rows); },() => { if (current) setData(null); });
    return () => { current = false; };
  }, [api,open,retry,routes]);
  if (!routes.length || !api.quality) return null;
  const pools = new Map(routes.map(r => [poolOf(r),r]));
  const allowed = scope.filter(id => pools.has(id));
  const {best, available} = advise(routes,data ?? [],allowed,kind,executor,strategy,bytes);
  return <section className="route-advisor" data-advice={open ? 'open' : 'closed'}>
    <button type="button" aria-expanded={open} data-advice-action="toggle" onClick={() => setOpen(v=>!v)}>
      <ListFilter size={14}/>{t('推荐路线','Route advisor')}
      <small>{t('按验收记录或参考成本选一路','Compare delivery history or estimated cost')}</small>
      <ChevronRight size={14}/>
    </button>
    {open && <div className="advisor-body">
      <div className="advisor-strategy">
        <strong>{t('候选供应商','Consider providers')}</strong>
        <select aria-label={t('推荐依据','Rank by')} value={strategy} disabled={disabled}
          data-advice-action="strategy" onChange={e=>setStrategy(e.target.value as Strategy)}>
          <option value="quality">{t('交付表现优先','Delivery first')}</option>
          <option value="cost">{t('参考成本优先','Cost first')}</option>
        </select>
      </div>
      <div className="advisor-chips">
        {[...pools].map(([id,r]) => {
          const group = routes.filter(x => poolOf(x) === id);
          const label = [...pools.values()].some(other => other.provider===r.provider && poolOf(other)!==id)
            ? r.provider+' · '+group[0]!.slot : r.provider;
          return <label key={id}>
            <input type="checkbox" data-advice-action="pool" disabled={disabled} checked={allowed.includes(id)}
              onChange={e=>setScope(e.currentTarget.checked ? [...allowed,id] : allowed.filter(p=>p!==id))}/>
            {label}
          </label>;
        })}
      </div>
      <div className="advisor-choice" role="status">
        {!allowed.length ? t('先勾选比较范围。推荐不会发送任务。','Select providers to compare. No task will be sent.')
          : !available ? t('所选范围没有可用路线，请检查预算与供应商状态。','No eligible routes. Check budgets and provider status.')
          : data === null ? <>{t('读取记录失败','History unavailable')}
            <button type="button" className="text-button" onClick={()=>setRetry(n=>n+1)}>{t('重试','Retry')}</button></>
          : !data ? t('正在读取近 30 天记录…','Loading 30 days of history…')
          : !best ? strategy === 'cost' ? t('没有完整的单价，先在用量页设置输入与输出价格。','Set both input and output prices in Usage.')
            : t('近 30 天内没有路线积累足够的成功交付证据，暂请手动选路。','Not enough successful delivery history in the last 30 days. Select manually.')
          : <>
            <div><b>{best.route.slot} · {best.route.model}</b>
              <span>{best.route.provider} · {best.settled ?
                t('通过 / 结案 ','Accepted / resolved ')+best.counts.accepted+'/'+best.settled :
                t('暂无结案记录','No resolved tasks')}
              {' · '}{best.cost === undefined ? t('价格未知','Price unknown') : '≈ $'+Number(best.cost.toPrecision(3))}</span>
            </div>
            <button type="button" className="text-button" data-advice-action="use" disabled={disabled}
              onClick={()=>{onChoose(best.route);setOpen(false);}}>
              {t('仅选此路','Use this route only')}<ArrowUpRight size={14}/>
            </button>
          </>}
      </div>
      {allowed.length>0 && <small>{strategy === 'cost'
        ? t('按原文每 4 字节约 1 Token、输出 1,024 Token 比价。未计模板和缓存，实际费用以供应商为准。',
          'Compares 1 input token per 4 bytes plus 1,024 output tokens. Excludes templates and caching. Actual charges may vary.')
        : t('近 30 天同类任务、相同执行方式。至少 '+minimumOutcomes+' 次结案且有通过记录，按通过数占结案数排序。结案含驳回和执行失败。',
          'Last 30 days, same task and executor. Requires '+minimumOutcomes+' resolved tasks and one acceptance. Denominator includes rejections and failures.')}
        {' '}{t('不保证可用余额。','Balance is not guaranteed.')}</small>}
    </div>}
  </section>;
}
