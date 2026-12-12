import { useEffect, useState } from 'react';
import type { DispatchAPI, DispatchQuality, DispatchRoute, StatsPeriod } from '../api/client';
import { combine } from '../dispatch-advice';
import { taskName } from '../dispatch';
import { useLang } from '../i18n';
import { useDispatchRevision } from './TaskRows';

type Snapshot = { rows: DispatchQuality[]; routes: DispatchRoute[] };

export function DispatchQualityPanel({api, period}: {api:DispatchAPI; period:StatsPeriod}) {
  const [revision,refresh] = useDispatchRevision(api);
  const [snapshot,setSnapshot] = useState<Snapshot|null>();
  const zh = useLang()==='zh';
  useEffect(() => {
    let live = true;
    void Promise.all([api.quality(period),api.status()]).then(([rows,status])=>{
      if (live) setSnapshot(status.available ? {rows,routes:status.routes} : null);
    },()=>{ if (live) setSnapshot(null); });
    return () => { live=false; };
  }, [api,period,revision]);
  if (!snapshot) return <div className="dispatch-quality" role="status">
    {snapshot === null ? <button type="button" className="text-button" onClick={refresh}>
      {zh?'无法读取路线表现，点击重试':'Route history unavailable. Retry'}</button> : '…'}
  </div>;
  return <QualityTable {...snapshot}/>;
}

export function QualityTable({rows,routes}:Snapshot) {
  const lang = useLang();
  const [kind,setKind] = useState('all');
  const t = (cn:string,en:string) => lang==='zh' ? cn : en;
  const filtered = rows.filter(row => kind==='all' || row.kind===kind);
  const totals = combine(filtered);
  const decided = totals.accepted + totals.rejected;
  const groups = new Map<string, DispatchQuality[]>();
  for (const row of filtered) {
    // Removed routes cannot be attributed to any current provider.
    const key = row.executor+'-'+row.routeId;
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key,group);
  }
  const names = new Map(routes.map(route=>[route.id,route]));
  return <section className="dispatch-quality" data-quality="ready">
    <div className="quality-title"><strong>{t('路线表现','Route performance')}</strong>
      <span>{t('人工通过','Accepted by reviewer')} {decided ? totals.accepted+' / '+decided : '—'}</span>
      <select value={kind} onChange={e=>setKind(e.target.value)} aria-label={t('任务类型','Task type')}>
        <option value="all">{t('全部模型任务','All model tasks')}</option>
        {(['prompt','summarize','review'] as const).map(k=><option key={k} value={k}>{taskName(k,lang)}</option>)}
      </select>
    </div>
    {!filtered.length ? <p>{t('这一时段没有可归入路线的结果。','No route outcomes for this period.')}</p> :
      <div className="quality-grid" tabIndex={0}>
        <table><thead><tr>
          <th>{t('执行方式与槽位','Executor and slot')}</th>
          <th>{t('通过','Accepted')}</th><th>{t('驳回','Rejected')}</th>
          <th>{t('执行失败','Failed')}</th><th>{t('待验收','In review')}</th><th>{t('待核实','Uncertain')}</th>
        </tr></thead>
        <tbody>{Array.from(groups,([key,group])=>{
          const row = group[0]!;
          const route = names.get(row.routeId);
          const label = route ? [route.slot, route.provider, route.model].join(' · ') : t('已移除或变更','Removed or changed');
          const counts = combine(group);
          return <tr key={key}><th scope="row" title={label}>
            <span>{row.executor==='claude'?'Claude Code':'API'}</span>{label}</th>
            <td>{counts.accepted}</td><td>{counts.rejected}</td><td>{counts.failed}</td>
            <td>{counts.review}</td><td>{counts.uncertain}</td>
          </tr>;
        })}</tbody></table>
      </div>}
    <p>{t('人工通过只与已验收的结果比较。按任务创建时间统计，早期未关联路线的任务不计入此表。',
      'Manual acceptance uses accepted and rejected results only. Grouped by creation date. Earlier tasks without route attribution are excluded.')}</p>
  </section>;
}
