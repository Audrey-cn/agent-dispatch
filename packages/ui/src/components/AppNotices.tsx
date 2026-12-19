import type { Dispatch, ReactNode, SetStateAction } from 'react';
import { X } from 'lucide-react';
import type { RecordEntry, Takeover, UpdateState } from '../api/client';
import { continuationReason, failureHint, toolWarning } from '../feedback';
import { useI18n } from '../i18n';
import type { useSoftwareUpdate } from '../useSoftwareUpdate';
import type { BridgeChoice } from '../useBridgeActions';
import { NoticeBar } from './NoticeBar';
import {
  configurationLinks,
  diagnoseRecord,
  type ConfigureRequest,
  type RepeatedFirstChunkTimeout,
  type SuspectedContextCeiling,
} from './inspector/analyze';
import type { Page } from './Workspace';

export function AppNotices({
  page,
  failure,
  toastEl,
  takeover,
  refresh,
  offline,
  setDecision,
  lowBalance,
  showBalances,
  muteBalance,
  requestFailure,
  inspectRequest,
  configure,
  setRequestFailure,
  setPage,
  thoughtAlert,
  setThoughtAlert,
  slowFirstChunkAlert,
  applyFirstChunkTimeout,
  dismissFirstChunkAlert,
  contextCeilingAlert,
  applyContextCeiling,
  dismissContextCeilingAlert,
  setInspectId,
  imageAlert,
  setImageAlert,
  openImage,
  hasPendingUpdate,
  availableUpdate,
  seenUpdate,
  setSeenUpdate,
  software,
  skipUpdate,
  requestSettings,
}: {
  page: Page;
  failure: string;
  toastEl: ReactNode;
  takeover: Takeover | null;
  refresh: () => Promise<void>;
  offline: boolean;
  setDecision: (choice: BridgeChoice | null) => void;
  lowBalance: string;
  showBalances: () => void;
  muteBalance: (value: string) => void;
  requestFailure: RecordEntry | null;
  inspectRequest: (r: RecordEntry) => void;
  configure: ConfigureRequest;
  setRequestFailure: Dispatch<SetStateAction<RecordEntry | null>>;
  setPage: Dispatch<SetStateAction<Page>>;
  thoughtAlert: { detail: string; taskId?: string; id: string; model: string } | null;
  setThoughtAlert: Dispatch<
    SetStateAction<{ detail: string; taskId?: string; id: string; model: string } | null>
  >;
  slowFirstChunkAlert: RepeatedFirstChunkTimeout | null;
  applyFirstChunkTimeout: (upstreamId: string, seconds: number) => Promise<void>;
  dismissFirstChunkAlert: (upstreamId: string) => void;
  contextCeilingAlert?: SuspectedContextCeiling | null;
  applyContextCeiling?: (slotId: string, maxTokens: number, maxOutputTokens: number) => Promise<void>;
  dismissContextCeilingAlert?: (slotId: string) => void;
  setInspectId: Dispatch<SetStateAction<string>>;
  imageAlert: string | null;
  setImageAlert: Dispatch<SetStateAction<string | null>>;
  openImage: Dispatch<SetStateAction<number>>;
  hasPendingUpdate: boolean;
  availableUpdate: UpdateState | null;
  seenUpdate: string;
  setSeenUpdate: Dispatch<SetStateAction<string>>;
  software: ReturnType<typeof useSoftwareUpdate>;
  skipUpdate: () => Promise<void>;
  requestSettings: (tab: 'backups' | 'about') => void;
}) {
  const { lang, t } = useI18n();
  const zh = lang === 'zh';
  const L = (a: string, b: string) => (zh ? a : b);
  const toolAlert = requestFailure && requestFailure.statusCode < 300 && toolWarning(requestFailure);
  const destination = requestFailure && !toolAlert && configurationLinks(requestFailure)[0];
  const stopped = requestFailure?.sanitizations.some(a => a.rule === 'replay_blocked');
  const hint = requestFailure && (toolAlert || destination || stopped || requestFailure.statusCode === 504)
    && diagnoseRecord(requestFailure,lang)?.title;
  const { installIssue, noticeKey } = software;
  function updateMessage(info: UpdateState) {
    if (software.failure === 'cancel') return L('未能确认取消，请检查更新状态', 'Cancellation unconfirmed. Check update status.');
    if (info.queued) return L('已预约在请求结束后更新', 'Update queued until idle');
    if (software.failure === 'install') return L('无法确认安装状态', 'Installation status unknown');
    if (installIssue) return L('安装未完成', 'Installation failed');
    if (info.transfer === 'failed') return L('更新下载或校验未完成', 'Update download or verification failed');
    return L(`发现 Dispatch 新版本 v${info.latest}`, `Dispatch v${info.latest} is available`);
  }
  return (
    <NoticeBar>
      {failure && toastEl}
      {takeover?.configInvalid && (
        <div key="config" className="notice-content" role="alert">
          <span>
            {lang === 'zh'
              ? '无法解析配置文件。请检查 JSON 或恢复已知可用的备份。'
              : 'Invalid JSON. Repair the file or restore a backup.'}
          </span>
          <button
            type="button"
            className="secondary-button"
            onClick={() => {
              requestSettings('backups');
              setPage('settings');
            }}
          >
            {lang === 'zh' ? '查看备份' : 'View backups'}
          </button>{' '}
          <button type="button" className="secondary-button" onClick={() => void refresh()}>
            {lang === 'zh' ? '重新检查' : 'Check again'}
          </button>
        </div>
      )}
      {offline && (
        <div key="offline" className="notice-content offline" role="alert">
          <span>
            {L(
              '网关连接异常，当前数据可能已过期。请检查服务或管理凭据。',
              'Gateway connection interrupted. Data may be stale. Check the service and admin credentials.',
            )}
          </span>
          <button className="secondary-button" onClick={() => void refresh()}>
            {L('重新连接', 'Reconnect')}
          </button>
        </div>
      )}
      {takeover?.modelsOutOfSync && <div key="unsynced" className="notice-content">
        <span>{L('Antigravity 中的槽位与 Dispatch 不一致。','The Antigravity slot list differs from Dispatch.')}</span>
        <button className="secondary-button" onClick={()=>setDecision('apply')}>{L('核对并同步…','Review & sync…')}</button>
      </div>}
      {lowBalance && <div key="balance" className="notice-content">
        <span>{L('额度偏低 · ','Low balance · ')}{lowBalance}</span>
        <button className="secondary-button" onClick={showBalances}>{L('查看余额','View balance')}</button>
        <button className="icon-button" aria-label={t.modal.close} onClick={() => muteBalance(lowBalance)}><X size={14}/></button>
      </div>}
      {requestFailure && (
        <div key="request" className={toolAlert ? 'notice-content' : 'notice-content request-problem'} role={toolAlert ? 'status' : 'alert'}>
          <span>
            <strong>
              {requestFailure.upstreamName || requestFailure.slotId} · HTTP{' '}
              {requestFailure.statusCode}
            </strong>{' '}
            · {hint || failureHint(requestFailure.statusCode, lang)}
            {toolAlert ? L('，请核对回执', '. Check tool results') : stopped && L('，已停止自动重发', '. Automatic replay stopped')}
          </span>
          <button
            className="secondary-button inspect-failure"
            onClick={() => {
              inspectRequest(requestFailure);
              setRequestFailure(null);
            }}
          >
            {L('查看请求', 'Inspect request')}
          </button>
          {destination ? <button className="secondary-button" data-repair={destination} onClick={() => {
            configure(destination,requestFailure.slotId,requestFailure.upstreamId);
            setRequestFailure(null);
          }}>
            {destination === 'search' ? L('配置搜索','Search settings') :
              destination === 'vision' ? L('配置代读','Reader settings') :
              destination === 'image' ? L('配置生图','Image settings') :
              destination === 'guard' ? L('调整等待时长','Adjust timeout') :
              L('配置备援','Backup settings')}
          </button> : !toolAlert && <button className="secondary-button" onClick={() => setPage('upstreams')}>
            {L('供应商', 'Providers')}
          </button>}
          <button
            className="icon-button"
            aria-label={t.modal.close}
            onClick={() => setRequestFailure(null)}
          >
            <X size={15} />
          </button>
        </div>
      )}
      {thoughtAlert && (
        <div key="thought" className="notice-content" role="status">
          <span>
            <strong>
              {lang === 'zh'
                ? `思考守护介入 · ${thoughtAlert.model}`
                : `Thought Guard · ${thoughtAlert.model}`}
            </strong>{' '}
            — {continuationReason(thoughtAlert.detail, lang)}
            {lang === 'zh'
              ? '，请查看请求记录并核对未完成项。'
              : '. Check Requests for unfinished work.'}
          </span>
          <button
            type="button"
            className="secondary-button"
            style={{ padding: '4px 10px', fontSize: 11.5 }}
            onClick={() => {
              setInspectId(thoughtAlert.id);
              setPage('inspector');
              setThoughtAlert(null);
            }}
          >
            {lang === 'zh' ? '查看诊断' : 'Inspect'}
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label={t.modal.close}
            onClick={() => setThoughtAlert(null)}
          >
            <X size={14} />
          </button>
        </div>
      )}
      {slowFirstChunkAlert && (
        <div key="slow-first-chunk" className="notice-content" role="status">
          <span>
            <strong>
              {L(
                `多次首包超时（${slowFirstChunkAlert.count} 次）· ${slowFirstChunkAlert.upstreamName}`,
                `Repeated first-chunk timeouts (${slowFirstChunkAlert.count}×) · ${slowFirstChunkAlert.upstreamName}`,
              )}
            </strong>{' '}
            —{' '}
            {slowFirstChunkAlert.bufferedLikely
              ? L(
                  '疑似三方中转或缓冲线路在思考阶段不流式输出、一次性返回。建议放宽首包等待时长。',
                  'This provider appears to buffer reasoning before sending the first chunk. Consider extending its first-chunk timeout.',
                )
              : L(
                  '近期连续触发首包等待超时，建议放宽首包等待时长。',
                  'Recent requests repeatedly timed out waiting for the first chunk. Consider extending its first-chunk timeout.',
                )}
          </span>
          <button
            type="button"
            className="primary-button"
            style={{ padding: '4px 10px', fontSize: 11.5 }}
            onClick={() => void applyFirstChunkTimeout(slowFirstChunkAlert.upstreamId, slowFirstChunkAlert.recommendedSec)}
          >
            {L(`一键放宽至 ${slowFirstChunkAlert.recommendedSec} 秒`, `Set to ${slowFirstChunkAlert.recommendedSec}s`)}
          </button>
          <button
            type="button"
            className="secondary-button"
            style={{ padding: '4px 10px', fontSize: 11.5 }}
            onClick={() => configure('guard', '', slowFirstChunkAlert.upstreamId)}
          >
            {L('自定义时长…', 'Customize…')}
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label={t.modal.close}
            onClick={() => dismissFirstChunkAlert(slowFirstChunkAlert.upstreamId)}
          >
            <X size={14} />
          </button>
        </div>
      )}
      {contextCeilingAlert && (
        <div key="context-ceiling" className="notice-content" role="status">
          <span>
            <strong>
              {L(
                `${contextCeilingAlert.slotName} 在大上下文请求中触发 ${contextCeilingAlert.count} 次上限拦截`,
                `${contextCeilingAlert.slotName} hit ${contextCeilingAlert.count} context-ceiling rejections`,
              )}
            </strong>{' '}
            —{' '}
            {contextCeilingAlert.shortChatSucceeded
              ? L(
                  `短对话正常，但长对话被拦截，该渠道实际可用窗口可能低于当前设置的 ${contextCeilingAlert.currentMaxTokens.toLocaleString()}。`,
                  `Short chats succeed while long threads are rejected; the relay's effective window is likely below ${contextCeilingAlert.currentMaxTokens.toLocaleString()}.`,
                )
              : L(
                  `近期大上下文请求连续被上游拦截，建议收紧上下文上限以提前触发自动压缩。`,
                  `Large-context requests were repeatedly rejected; tighten the slot context window so clients compact earlier.`,
                )}
          </span>
          {applyContextCeiling && (
            <button
              type="button"
              className="primary-button"
              style={{ padding: '4px 10px', fontSize: 11.5 }}
              onClick={() =>
                void applyContextCeiling(
                  contextCeilingAlert.slotId,
                  contextCeilingAlert.recommendedMaxTokens,
                  contextCeilingAlert.recommendedMaxOutputTokens,
                )
              }
            >
              {L(
                `一键收紧至 ${Math.round(contextCeilingAlert.recommendedMaxTokens / 1000)}K / ${Math.round(contextCeilingAlert.recommendedMaxOutputTokens / 1000)}K`,
                `Cap to ${Math.round(contextCeilingAlert.recommendedMaxTokens / 1000)}K / ${Math.round(contextCeilingAlert.recommendedMaxOutputTokens / 1000)}K`,
              )}
            </button>
          )}
          <button
            type="button"
            className="secondary-button"
            style={{ padding: '4px 10px', fontSize: 11.5 }}
            onClick={() => configure('context', contextCeilingAlert.slotId)}
          >
            {L('手动调整…', 'Adjust…')}
          </button>
          {dismissContextCeilingAlert && (
            <button
              type="button"
              className="icon-button"
              aria-label={t.modal.close}
              onClick={() => dismissContextCeilingAlert(contextCeilingAlert.slotId)}
            >
              <X size={14} />
            </button>
          )}
        </div>
      )}
      {imageAlert && (
        <div key="image" className="notice-content" role="status">
          <span>
            <strong>
              {lang === 'zh'
                ? `生图未启用 · ${imageAlert}`
                : `Image generation unavailable · ${imageAlert}`}
            </strong>{' '}
            —{' '}
            {lang === 'zh'
              ? '请在扩展能力中选择生图模型。'
              : 'Choose an image model in Capabilities.'}
          </span>
          <button
            type="button"
            className="secondary-button"
            style={{ padding: '4px 10px', fontSize: 11.5 }}
            onClick={() => {
              openImage((n) => n + 1);
              setPage('capabilities');
              setImageAlert(null);
            }}
          >
            {lang === 'zh' ? '去配置生图' : 'Configure'}
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label={t.modal.close}
            onClick={() => setImageAlert(null)}
          >
            <X size={14} />
          </button>
        </div>
      )}
      {(hasPendingUpdate || installIssue) &&
        availableUpdate &&
        (availableUpdate.queued || ((installIssue || !availableUpdate.ready) && noticeKey !== seenUpdate)) &&
        page !== 'settings' &&
        !software.busyUpdate && (
          <div key="app-update" data-kind="update" className="notice-content" role={installIssue ? 'alert' : 'status'}>
            <span>{updateMessage(availableUpdate)}</span>
            <button
              type="button"
              className="primary-button"
              style={{ padding: '4px 10px', fontSize: 12 }}
              onClick={() => {
                setSeenUpdate(noticeKey);
                requestSettings('about');
                setPage('settings');
              }}
            >
              {availableUpdate.queued ? L('管理', 'Manage') : installIssue ? L('查看详情', 'Details') : L('前往更新', 'Update')}
            </button>
            {!installIssue && <button
              type="button"
              className="secondary-button"
              style={{ padding: '4px 10px', fontSize: 12 }}
              onClick={() => availableUpdate.queued ? void software.cancelUpdate() : void skipUpdate()}
            >
              {availableUpdate.queued ? L('取消等待','Cancel') : L('忽略此版本','Skip')}
            </button>}
            {!availableUpdate.queued && <button
              className="icon-button"
              aria-label={L('本次关闭', 'Dismiss for this session')}
              onClick={() => setSeenUpdate(noticeKey)}
            >
              <X size={14} />
            </button>}
          </div>
        )}
    </NoticeBar>
  );
}
