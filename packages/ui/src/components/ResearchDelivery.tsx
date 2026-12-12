import { useEffect, useState, type ReactNode } from 'react';
import { Inbox, RefreshCw } from 'lucide-react';
import type { ResearchDeliveryAction, ResearchStatus } from '../api/client';
import { useLang } from '../i18n';

type Delivery = NonNullable<ResearchStatus['delivery']>;
type InboxStatus = NonNullable<Delivery['inbox']>;

function utc(ms: number) {
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '—';
}

export function ResearchDelivery({ status, busy, activity, change, children }: {
  status: ResearchStatus;
  busy: boolean;
  activity?: ResearchDeliveryAction;
  change: (action: ResearchDeliveryAction) => void;
  children?: ReactNode;
}) {
  const zh = useLang() === 'zh';
  const d = status.delivery;
  if (!d) return null;
  const receiver = d.role === 'receiver';
  const canEnable = status.enabled && status.state !== 'unavailable' && d.state !== 'unavailable';
  const pending = status.state === 'ready' && !status.preview && d.enabled;
  const title = zh ? '周报自动回流' : 'Automatic weekly delivery';
  const labels: Record<Delivery['state'], string> = {
    off: zh ? '已关闭' : 'Off',
    waiting: zh ? '等待连接' : 'Waiting for connection',
    connected: zh ? '已连接' : 'Connected',
    retry: zh ? '连接失败，稍后自动重试' : 'Connection failed. Will retry automatically.',
    sent: receiver ? (zh ? '本机周报已入箱' : 'Local report received') : (zh ? '已送达' : 'Delivered'),
    unavailable: zh ? '回流暂不可用' : 'Delivery unavailable',
  };
  const progress: Record<ResearchDeliveryAction, string> = {
    enable: zh ? '正在开启回流…' : 'Enabling delivery…',
    disable: zh ? '正在停止回流…' : 'Stopping delivery…',
    sync: zh ? '正在收取周报…' : 'Collecting reports…',
    clear: zh ? '正在清空收件箱…' : 'Clearing inbox…',
  };
  return (
    <div className="setting-block research-delivery" data-role={d.role}>
      <div className="setting-row">
        <span>
          {title}
          <small id="delivery-target">
            {receiver
              ? zh ? '本机收件端' : 'Receiver on this device'
              : zh ? '发送至配对收件端' : 'Paired receiver'} · <bdi>{d.receiver}</bdi>
            {receiver && d.peer && <>{zh ? '　配对设备' : ' · Paired device'} · <bdi>{d.peer}</bdi></>}
          </small>
        </span>
        <input type="checkbox" role="switch" data-research="delivery"
          aria-label={title} aria-describedby="delivery-target delivery-boundaries"
          checked={d.enabled} disabled={busy || (!d.enabled && !canEnable)}
          onChange={() => change(d.enabled ? 'disable' : 'enable')} />
      </div>
      <div className="research-info" id="delivery-boundaries">
        {!status.enabled && <strong>{zh ? '请先开启本机模板研究。' : 'Enable the local template study first.'}</strong>}
        <p>{zh
          ? '为改进模板效率，收件端每 15 分钟收取本机分档周报，并通过 SSH 拉取配对设备的周报。仅限单独授权后的完整统计周，旧周报不补传。每期自动交付或手动另存，二选一。'
          : 'To improve template efficiency, the receiver collects local reports and pulls grouped reports from the paired device over SSH every 15 minutes. Only full weeks after separate opt-in qualify. Older reports are excluded. Each week allows either delivery or a manual save.'}</p>
        <p>{zh
          ? '两端 Mirage 须在下次换周前同时在线，离线时会重试。关闭回流即停止收发，本机试算继续。关闭本机研究也会撤回回流授权。已收周报自统计周结束起最多保留 28 天，到期自动清理，也可在收件端提前清空。'
          : 'Both apps must be online together before the next week starts. Offline transfers retry. Turning off delivery keeps local estimates. Turning off the study also revokes delivery. Reports expire 28 days after the reporting week ends. The receiver can clear them sooner.'}</p>
      </div>
      <div className="research-progress" data-state={d.state}>
        <div className="research-line">
          <span role="status" className="delivery-state">{activity ? progress[activity] : labels[d.state]}</span>
          {receiver && <button className="secondary-button" data-research="sync"
            disabled={busy || !d.enabled || !canEnable} onClick={() => change('sync')}>
            <RefreshCw size={13} />{zh ? '立即收取' : 'Collect now'}
          </button>}
        </div>
        {pending && <small>{zh ? '上期周报待交接，暂不可另存。' : 'Last week’s report is awaiting delivery. Manual save is unavailable.'}</small>}
        <div className="delivery-times">
          <small>{zh ? '上次连接' : 'Last connected'} · {d.checkedAt === undefined ? '—' : utc(d.checkedAt)}</small>
          {d.sentAt !== undefined && <small>{zh ? '上次送达' : 'Last delivered'} · {utc(d.sentAt)}</small>}
          {d.enabled && d.nextAt !== undefined && <small>{zh ? '下份周报最早可交付' : 'Next report eligible from'} · {utc(d.nextAt)}</small>}
        </div>
      </div>
      {receiver && (d.inbox ? (
        <ReceivedReports key={JSON.stringify([d.receiver, d.inbox.period, d.inbox.hasReports])}
          inbox={d.inbox} busy={busy} clear={() => change('clear')} />
      ) : <div><small>{zh ? '暂时无法读取收件箱。' : 'Inbox temporarily unavailable.'}</small></div>)}
      {children}
    </div>
  );
}

function ReceivedReports({ inbox, busy, clear }: { inbox: InboxStatus; busy: boolean; clear: () => void }) {
  const zh = useLang() === 'zh';
  const [confirm, setConfirm] = useState(false);
  useEffect(() => {
    if (busy) setConfirm(false);
  }, [busy]);
  const weekStart = inbox.period === null ? '—' : utc(inbox.period * 604800000).slice(0, 10);
  const hasWeek = inbox.hasReports && weekStart !== '—' && inbox.decision !== 'empty';
  const showBands = hasWeek && inbox.decision === 'investigate_only';
  return (
    <div className="research-progress research-inbox" data-research="inbox">
      <div className="research-line">
        <span>
          <Inbox size={15} /> {zh ? '已收周报' : 'Received reports'}
          {hasWeek && <small>{zh ? '统计周始于' : 'Week starting'} {weekStart} UTC</small>}
        </span>
        {inbox.hasReports && !confirm && (
          <button data-research="clear-inbox" className="text-button" disabled={busy} onClick={() => setConfirm(true)}>
            {zh ? '清空收件箱…' : 'Clear inbox…'}
          </button>
        )}
      </div>
      {!hasWeek && inbox.hasReports ? (
        <small>{zh ? '无法核对统计周期，暂不展示分布。' : 'Reporting week unavailable. Distribution hidden.'}</small>
      ) : !hasWeek ? (
        <small>{zh ? '暂无已收周报。' : 'No reports received yet.'}</small>
      ) : !showBands ? (
        <small>{zh ? '该周不同编号的周报不足 20 份，暂不展示分布。' : 'Fewer than 20 distinct reports for this week. Distribution hidden.'}</small>
      ) : (
        <>
          <small>{zh
            ? '各一次完成率档位对应的周报占比。报告编号不代表独立设备，仅供排查。'
            : 'Share of reports by single-attempt completion rate. Report IDs do not establish independent devices. For investigation only.'}</small>
          <dl className="delivery-bands">
            {Object.entries(inbox.shareByBand).map(([band, share]) => (
              <div key={band}>
                <dt>{band === 'suppressed' ? (zh ? '比例已隐藏' : 'Rate hidden') : band}</dt>
                <dd>{share === 'suppressed' ? (zh ? '占比隐藏' : 'Share hidden') : share}</dd>
              </div>
            ))}
          </dl>
        </>
      )}
      {confirm && <div className="research-line delivery-confirm">
        <span role="alert">{zh ? '清空本机所有已收周报？此操作无法撤销。' : 'Clear all reports received here? This cannot be undone.'}</span>
        <button data-research="clear-inbox" className="text-button" disabled={busy}
          onClick={() => { setConfirm(false); clear(); }}>{zh ? '确认清空' : 'Confirm clear'}</button>
        <button className="secondary-button" onClick={() => setConfirm(false)}>{zh ? '取消' : 'Cancel'}</button>
      </div>}
    </div>
  );
}
