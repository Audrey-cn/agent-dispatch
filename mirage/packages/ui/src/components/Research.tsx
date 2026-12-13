import { Check, Download, RefreshCw, ShieldCheck } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ResearchDeliveryAction, ResearchStatus } from '../api/client';
import { useLang } from '../i18n';
import { ResearchDelivery } from './ResearchDelivery';

type Desktop = NonNullable<Window['mirageDesktop']>;
type ResearchBridge = Required<Pick<Desktop, 'researchStatus' | 'researchChoose' | 'researchExport'>> &
  Pick<Desktop, 'researchDelivery'>;
type Surface = 'welcome' | 'upgrade' | 'settings';
type Change = { choose: boolean } | { save: string } | { delivery: ResearchDeliveryAction };
type Notice = 'enabled' | 'withdrawn' | 'unconfirmed' | 'saved' | 'cancelled' | 'failed' | 'cleared' | 'deliveryFailed';

export function researchBridge(desktop?: Desktop): ResearchBridge | undefined {
  if (desktop?.researchStatus && desktop.researchChoose && desktop.researchExport)
    return desktop as ResearchBridge;
}

// Only suppress repeated setup invitations. Upgrades use the existing release acknowledgement.
// Consent lives exclusively in the desktop process.
const seen = 'mirage-research-welcome-seen';
function markSeen() {
  localStorage.setItem(seen, '1');
}

export function Research({ surface }: { surface: Surface }) {
  const bridge = researchBridge(typeof window === 'undefined' ? undefined : window.mirageDesktop);
  const [skip] = useState(() => surface === 'welcome' && bridge && localStorage.getItem(seen) === '1');
  if (!bridge || skip) return null;
  return <>
    <ResearchPanel surface={surface} bridge={bridge} />
    {surface === 'settings' && <ReviewStudy />}
  </>;
}

function ReviewStudy() {
  const desktop = typeof window === 'undefined' ? undefined : window.mirageDesktop;
  const bridge = useMemo(() => {
    if (!desktop?.studyStatus || !desktop.studyChoose || !desktop.studyExport) return;
    return {researchStatus:desktop.studyStatus, researchChoose:desktop.studyChoose, researchExport:desktop.studyExport};
  },[desktop]);
  return bridge ? <ResearchPanel surface="settings" bridge={bridge} review /> : null;
}

export function ReviewTerms() {
  const zh = useLang() === 'zh';
  return <div className="research-info" id="study-boundaries">
    <p>{zh ? '只抽样开启后发生的人工验收决定，每次只记通过或驳回。不回填历史，不记录任务内容、编号、模型、供应商、执行方式、身份或密钥。'
      : 'Samples new manual review decisions after opt-in, recording only accept or reject. No history, task text, IDs, models, providers, executors, identities or keys.'}</p>
    <p>{zh ? '每周四 00:00 UTC 开始，每期最多 50 条，只保留本期和上期。完整授权一周且样本满 20 条才生成周报，任一组不足 5 条时隐藏比例。'
      : 'Weeks begin Thursday at 00:00 UTC. Up to 50 samples per week, kept for the current and previous week. Reports require a full week and at least 20 decisions. Rates are hidden if either group has fewer than 5.'}</p>
    <p>{zh ? '周报仅含研究问题与声明摘要、周期、样本量和比例分档、一次性随机编号。可预览并手动另存一次，不自动上传。关闭会清除样本和待导出报告，已保存文件由你管理。'
      : 'Preview and save once. Reports contain the study, notice digest, week, size and rate bands, and a random single-use ID. No automatic uploads. Turning off clears samples and pending reports. Saved files remain yours.'}</p>
  </div>;
}

function ResearchPanel({ surface, bridge, review = false }: { surface: Surface; bridge: ResearchBridge; review?: boolean }) {
  const settings = surface === 'settings';
  const [status, setStatus] = useState<ResearchStatus>();
  const [notice, setNotice] = useState<Notice>();
  const [pending, setPending] = useState<Change>();
  const busy = !!pending;
  const changing = useRef(false);
  const revision = useRef(0);
  const zh = useLang() === 'zh';
  const refresh = useCallback(async () => {
    if (changing.current) return;
    const id = ++revision.current;
    try {
      const next = await bridge.researchStatus();
      if (id === revision.current) setStatus(next);
    } catch {
      if (id === revision.current) setStatus({ enabled: false, state: 'unavailable' });
    }
  }, [bridge]);
  useEffect(() => {
    void refresh();
    return () => { revision.current++; };
  }, [refresh]);
  useEffect(() => {
    // The receiver retains and expires reports even after the local study is turned off.
    if (!settings || (!status?.enabled && status?.delivery?.role !== 'receiver') || status.state === 'unavailable') return;
    const tick = () => { if (!document.hidden) void refresh(); };
    const timer = window.setInterval(tick, 30000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [settings, status?.enabled, status?.state, status?.delivery?.role, refresh]);

  const invite = !settings && status?.state === 'off' && !status.enabled;
  useEffect(() => {
    if (invite) markSeen();
  }, [invite]);

  // Invalidate in-flight reads before a change, especially when revoking access.
  async function change(action: Change) {
    if (changing.current) return;
    changing.current = true;
    revision.current++;
    setPending(action);
    setNotice(undefined);
    let reload = 'save' in action;
    try {
      if ('delivery' in action) {
        if (!bridge.researchDelivery) return;
        const next = await bridge.researchDelivery(action.delivery);
        setStatus(next);
        const d = next.delivery;
        if (!d || (action.delivery === 'enable' && !d.enabled) || (action.delivery === 'disable' && d.enabled))
          setNotice('deliveryFailed');
        else if (action.delivery === 'clear')
          setNotice(d.inbox?.hasReports === false ? 'cleared' : 'deliveryFailed');
      } else if ('save' in action) {
        const result = await bridge.researchExport(action.save);
        setNotice(result);
        if (result === 'saved') setStatus(undefined);
      } else {
        const next = await bridge.researchChoose(action.choose);
        setStatus(next);
        if (next.state === 'unavailable' || next.enabled !== action.choose) setNotice('unconfirmed');
        else {
          if (!review) markSeen();
          setNotice(action.choose ? 'enabled' : 'withdrawn');
        }
      }
    } catch {
      reload = true;
      setStatus(undefined);
      setNotice('save' in action ? 'failed' : 'delivery' in action ? 'deliveryFailed' : 'unconfirmed');
    } finally {
      changing.current = false;
      setPending(undefined);
      if (reload) void refresh();
    }
  }

  const messages = {
    enabled: zh ? '已开启。可随时在设置的「隐私」中关闭。' : 'Enabled. Turn it off at any time in Settings → Privacy.',
    withdrawn: zh ? '已关闭，待导出的研究数据已清除。' : 'Off. Pending study data cleared.',
    unconfirmed: zh ? '无法确认变更，请在设置的「隐私」中核对状态。' : 'Change unconfirmed. Check Settings → Privacy.',
    saved: zh ? '周报已保存到你选择的位置。' : 'Weekly report saved to your chosen location.',
    cancelled: zh ? '已取消另存。' : 'Save cancelled.',
    cleared: zh ? '已清空本机收件箱。' : 'The inbox on this device was cleared.',
    deliveryFailed: zh ? '无法确认回流操作结果。请核对当前状态后重试。' : 'Could not confirm the result. Check the delivery status and retry.',
    failed: zh ? '未能另存。请核对周报状态和保存位置。周报取出后若写入失败，本期可能无法再次导出。' : 'Save failed. Check the report status and destination. If writing failed after retrieval, this report may no longer be available.',
  };
  const message = notice && (
    <div role="status" className="research-notice" data-notice={notice}>
      {notice === 'enabled' && <Check size={14} />}
      {messages[notice]}
    </div>
  );
  if (!settings) {
    if (!invite) return message || null;
    return <ResearchInvite surface={surface} paired={!!status.delivery} busy={busy} enable={() => void change({ choose: true })} message={message} />;
  }
  const title = review ? (zh ? '派工验收研究' : 'Dispatch review study') : (zh ? '本机模板研究' : 'Local template study');
  const showDelivery = !!(status?.delivery && bridge.researchDelivery);
  const deliveryNotice = showDelivery && (notice === 'deliveryFailed' || notice === 'cleared');
  return (
    <section className="research-settings" data-study={review ? "review" : "gateway"}>
      <div className="setting-block">
        <div className="setting-row">
          <span>
            {title}
            <small>
              {review ? (zh ? '自愿参与，了解模板产物的人工验收情况。独立于网关研究。' : 'Optional review feedback for template improvement. Independent of gateway research.')
                : zh ? '自愿参与，帮助改进模板，提升任务效率。' : 'Help improve templates and task efficiency. Participation is optional.'}
            </small>
          </span>
          {!status ? <small role="status">{zh ? '读取中…' : 'Loading…'}</small>
            : status.state !== 'unavailable' && (
              <input type="checkbox" role="switch" data-research={review ? "study-toggle" : "toggle"}
                aria-label={title} aria-describedby={review ? "study-boundaries" : "research-boundaries"}
                checked={status.enabled} disabled={busy} onChange={() => void change({ choose: !status.enabled })} />
            )}
        </div>
        {review ? <ReviewTerms /> : <ResearchTerms id="research-boundaries" paired={!!status?.delivery} />}
        {status?.state === 'unavailable' ? (
          <div className="research-line">
            <span role="alert">{zh ? '暂时无法读取研究状态。' : 'Study status is unavailable.'}</span>
            <button className="secondary-button" disabled={busy} onClick={() => { setNotice(undefined); void refresh(); }}>
              {zh ? '重试' : 'Retry'}
            </button>
            <button className="text-button" disabled={busy} data-research="withdraw" onClick={() => void change({ choose: false })}>
              {zh ? '撤回并清除' : 'Withdraw and clear'}
            </button>
          </div>
        ) : status?.enabled && (
          <ResearchProgress review={review} status={status} busy={busy} refresh={() => void refresh()} save={(save) => void change({ save })} />
        )}
        {!deliveryNotice && message}
      </div>
      {showDelivery && status && (
        <ResearchDelivery status={status} busy={busy} change={(delivery) => void change({ delivery })}
          activity={pending && 'delivery' in pending ? pending.delivery : undefined}>
          {deliveryNotice && message}
        </ResearchDelivery>
      )}
    </section>
  );
}

function ResearchTerms({ id, paired }: { id?: string; paired?: boolean }) {
  const zh = useLang() === 'zh';
  return (
    <div className="research-info" id={id}>
      <p>{zh
        ? '仅对同意后桌面网关新发起的常规流式生成请求做本机随机抽样，统计一次尝试就顺利完成的比例。重试、额外续写、中断或失败均不计为一次完成。这个比例无法衡量回答质量。'
        : 'After opt-in, Mirage randomly samples new standard streaming generation requests on this desktop gateway. It measures the share completed in one attempt. Retries, extra continuations, interruptions and failures do not count as first-pass completions. This does not measure answer quality.'}</p>
      <p>{paired ? zh
        ? '研究不记录请求或回复内容、身份、密钥或模型名。本机只保留本期和上期样本。关闭研究会同时撤回自动回流，清除本机样本和待导出周报。已另存的文件由你管理，已送达的周报由收件端管理。'
        : 'No request or reply content, identities, keys or model names are recorded. Only the current and previous samples are kept. Turning off the study also stops delivery and clears local samples and pending reports. You manage saved files. Delivered reports remain with the receiver.'
        : zh
        ? '研究不记录请求或回复内容、身份、密钥或模型名，不自动上传。只保留本期和上期数据。关闭后清除本机样本和待导出周报，已另存的文件由你管理。'
        : 'The study excludes requests and replies, identities, keys and model names. Nothing is uploaded automatically. Only the current and previous periods are kept. Turning it off clears local samples and pending reports. You manage files already saved.'}</p>
      <p>{zh
        ? '每周四 00:00 UTC 开始，连续开启满一个完整周期（7 天）才可出周报，首份可能需近两周。每期最多抽取 50 条，少于 20 条不出周报，一次完成或其他请求任一组不足 5 条时隐藏比例。'
        : 'Weeks start Thursday at 00:00 UTC. A report requires a full seven-day week of participation, so the first can take nearly two weeks. Each sample is capped at 50. Fewer than 20 means no report. The rate is hidden if either group has fewer than 5.'}</p>
      <p>{paired ? zh
        ? '默认手动另存，自动回流需要在隐私设置中单独授权。周报包含研究问题与声明摘要、周期、样本量档、比例档和一次性随机编号。'
        : 'Saving is manual by default. Automatic delivery needs separate permission in Privacy. Reports contain the study and notice digest, period, sample size and rate bands, and a one-time random ID.'
        : zh
        ? '周报仅在你手动确认后另存，包含研究问题与声明摘要、周期、样本量档、比例档和一次性随机编号。'
        : 'Only you can choose to save a report. It includes the study and notice digest, period, sample size and rate bands, and a one-time random ID.'}</p>
    </div>
  );
}

export function ResearchInvite({ surface, enable, busy, message, paired }: {
  surface: 'welcome' | 'upgrade'; enable: () => void; busy: boolean; message?: React.ReactNode; paired?: boolean;
}) {
  const zh = useLang() === 'zh';
  const [selected, select] = useState(false);
  const [scope, showScope] = useState(false);
  const title = zh ? '参与本机模板研究（可选）' : 'Join the local template study (optional)';
  const welcome = surface === 'welcome';
  const confirm = <button type="button" data-research="enable" className={welcome ? 'setup-primary' : 'secondary-button'}
    disabled={!selected || busy} onClick={enable}>
    {zh ? '确认开启' : 'Confirm and enable'}
  </button>;
  return (
    <div className="research-invite" data-surface={surface}>
      <div className="research-line">
        <label>
          <input type="checkbox" checked={selected} disabled={busy}
            aria-describedby="research-summary" onChange={(e) => {
              select(e.target.checked);
              if (welcome) showScope(e.target.checked);
            }} />
          {title}
        </label>
        {welcome ? <button type="button" aria-expanded={scope} aria-controls="setup-consent"
          onClick={() => showScope(!scope)}>
          {scope ? (zh ? '收起说明' : 'Hide details') : (zh ? '了解范围' : 'What is shared?')}
        </button> : confirm}
      </div>
      <div id={welcome ? 'setup-consent' : undefined} className={welcome ? 'setup-consent' : undefined} hidden={welcome && !scope}>
        <p id="research-summary">
          {zh
            ? '帮助改进模板。仅在本机随机抽样开启后的新流式生成请求，统计一次完成率。不记录内容、身份、密钥或模型名，不自动上传。可随时在设置中关闭。'
            : 'Help improve templates. Mirage samples new streaming requests locally after opt-in to measure single-attempt completion. No content, identities, keys, model names or automatic uploads. Turn off anytime in Settings.'}
        </p>
        <details>
          <summary>{zh ? '抽样与周报说明' : 'Sampling and weekly reports'}</summary>
          <ResearchTerms paired={paired} />
        </details>
        {welcome && confirm}
      </div>
      {message}
    </div>
  );
}

export function ResearchProgress({ status, busy, refresh, save, review }: {
  review?: boolean;
  status: ResearchStatus; busy: boolean; refresh: () => void; save: (sha: string) => void;
}) {
  const zh = useLang() === 'zh';
  const size = status.sampleSize ?? 0;
  const trial = size >= 20 && status.localRate;
  const next = status.nextAt && new Date(status.nextAt).toISOString().slice(0, 10);
  const label = zh ? '本期抽样' : 'Current sample';
  return (
    <div className="research-progress">
      <div className="research-line">
        <span>{label} <strong>{size} / 50</strong></span>
        <button className="text-button" disabled={busy} onClick={refresh}>
          <RefreshCw size={13} /> {zh ? '刷新' : 'Refresh'}
        </button>
      </div>
      <progress max={50} value={size} aria-label={label} />
      {trial && <small>{review ? (zh ? '本期人工通过率（仅本机试算）' : 'Local manual acceptance rate') : zh ? '本期一次完成率（仅本机试算）' : 'Current single-attempt rate (local estimate only)'} · {
        trial === 'suppressed' ? (zh ? '任一组不足 5 条，比例已隐藏' : 'Hidden because a group has fewer than 5') : trial
      }</small>}
      {next && <small>{zh ? '下一份周报最早可用时间' : 'Next possible report'} · {next} 00:00 UTC</small>}
      {status.state === 'insufficient' && <small>{status.delivery
        ? (zh ? '上期暂无可导出的周报。' : 'No report available for the previous week.')
        : (zh ? '上期不足 20 条，未生成周报。' : 'The previous sample was below 20. No report was generated.')}</small>}
      {status.state === 'exported' && <small>{status.delivery
        ? (zh ? '上期周报已取出，无法再次导出。' : 'The previous report has been retrieved and cannot be exported again.')
        : (zh ? '上期周报已另存，每期可另存一次。' : 'Previous report saved. Each report can be saved once.')}</small>}
      {status.state === 'ready' && status.preview && (
        <WeeklyReport key={status.preview.sha256} paired={!!status.delivery} preview={status.preview} busy={busy} save={save} />
      )}
    </div>
  );
}

function WeeklyReport({ preview, busy, save, paired }: {
  preview: NonNullable<ResearchStatus['preview']>; busy: boolean; save: (sha: string) => void; paired: boolean;
}) {
  const zh = useLang() === 'zh';
  const [open, setOpen] = useState(false);
  return (
    <div className="research-report">
      <div className="research-line">
        <span><ShieldCheck size={15} /> {zh ? '上期分档周报' : 'Previous week · grouped report'}</span>
        <button data-research="preview" className="secondary-button" aria-expanded={open}
          onClick={() => setOpen(!open)} disabled={busy}>
          {open ? (zh ? '收起预览' : 'Hide preview') : (zh ? '预览完整 JSON' : 'Preview full JSON')}
        </button>
      </div>
      {open && <>
        <pre tabIndex={0}>{preview.json}</pre>
        <div className="research-line">
          <small>{paired
            ? (zh ? '手动另存后，本期周报将不再自动交付。' : 'Saving manually prevents automatic delivery for this week.')
            : (zh ? '每期只可另存一次。分享前请自行核对内容。' : 'One save per week. Review before sharing.')}</small>
          <button className="secondary-button" data-research="export" disabled={busy} onClick={() => save(preview.sha256)}>
            <Download size={14} /> {zh ? '另存为 JSON…' : 'Save JSON as…'}
          </button>
        </div>
      </>}
    </div>
  );
}
