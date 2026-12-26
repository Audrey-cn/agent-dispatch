import { useEffect, useRef, useState } from 'react';
import { Check, Copy, X } from 'lucide-react';
import type { RecordEntry } from '../../api/client';
import { continuationReason, repeatedToolCall } from '../../feedback';
import { fill, protocolLabel, useI18n } from '../../i18n.js';
import { BillingDetails } from '../UsageBudgetPanel';
import { ImageDeliveryDetails } from './ImageDeliveryDetails';
import { configurationLinks, diagnoseRecord, recordEstimatedInputTokens, recordTurnCount, recoveryDetail, recordOutputTokPerSec, recordThinkingEffort, recordReferenceUsd, requestResult, type ConfigureRequest } from './analyze';
import { COLUMNS_EN, COLUMNS_ZH, FIX_TEXT_EN, FIX_TEXT_ZH, MAIN, guarded } from './constants';

export function RequestDetails({ record: r, close, configure }: { record: RecordEntry; close: () => void; configure?: ConfigureRequest }) {
  const reference = r.billing?.length ? undefined : recordReferenceUsd(r);
  const speed = recordOutputTokPerSec(r);
  const effort = recordThinkingEffort(r);
  const { t, lang } = useI18n();
  const L = (zh: string, en: string) => (lang === 'zh' ? zh : en);
  const dialog = useRef<HTMLDialogElement>(null);
  const [copied, setCopied] = useState<'copied' | 'failed' | ''>('');
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  useEffect(() => {
    if (!copied) return;
    const timeout = window.setTimeout(() => setCopied(''), 2000);
    return () => clearTimeout(timeout);
  }, [copied]);
  const copyDiagnostic = async (rec: RecordEntry) => {
    const bundle = {
      dispatchDiagnosticVersion: 1,
      exportedAt: new Date().toISOString(),
      redacted: true,
      request: {
        id: rec.id,
        timestamp: rec.timestamp,
        slotId: rec.slotId,
        upstreamName: rec.upstreamName,
        protocol: rec.protocol,
        targetModel: rec.targetModel,
        isStream: rec.isStream,
        statusCode: rec.statusCode,
        retryAfterSeconds: rec.retryAfterSeconds,
        firstOutputMs: rec.firstOutputMs,
        thinkingMs: rec.thinkingMs,
        maxIdleMs: rec.maxIdleMs,
        continuity: rec.continuity,
        responseState: rec.responseState,
        hasToolResult: rec.hasToolResult,
        ttfbMs: rec.ttfbMs !== undefined ? Math.round(rec.ttfbMs) : undefined,
        totalMs: Math.round(rec.totalMs),
        hasImages: rec.hasImages,
        imageCount: rec.imageCount,
        toolCount: rec.toolCount,
        usage: 'usage' in rec ? rec.usage : undefined,
        billing: rec.billing,
        errorMessage: rec.errorMessage,
        failoverAttempts: rec.failoverAttempts,
        sanitizations: rec.sanitizations,
        inboundSummary: 'inboundSummary' in rec ? rec.inboundSummary : undefined,
      },
    };
    try {
      await navigator.clipboard.writeText(JSON.stringify(bundle, null, 2));
      setCopied('copied');
    } catch {
      setCopied('failed');
    }
  };
  const sanitized = r.sanitizations.filter(a => !['image_delivery', 'vision_relayed', 'vision_relay_failed', 'image_blocked', 'image_route_skipped', 'history_images_pruned', 'history_images_omitted'].includes(a.rule));
  const result = requestResult(r, lang);
  const diagnosis = diagnoseRecord(r, lang);
  const columns = lang === 'zh' ? COLUMNS_ZH : COLUMNS_EN;
  const fixText = (rule: string) => (lang === 'zh' ? FIX_TEXT_ZH : FIX_TEXT_EN)[rule] ?? rule;
  const ruleName = (rule: string) => (t.inspector.rules as Record<string, string>)[rule] ?? fixText(rule);
  const ms = (n?: number) => (n === undefined ? '—' : Math.round(n) + ' ' + t.inspector.ms);
  return (
    <dialog
      ref={dialog}
      className="request-dialog"
      aria-labelledby="request-detail-title"
      onCancel={close}
      onClick={(e) => {
        if (e.target === dialog.current) close();
      }}
    >
      <header className="modal-header">
        <h3 id="request-detail-title">{t.inspector.detail}</h3>
        <button type="button" className="secondary-button" onClick={() => void copyDiagnostic(r)}>
          {copied === 'copied' ? <Check size={14} /> : <Copy size={14} />}{' '}
          {copied === 'copied'
            ? L('已复制脱敏诊断包', 'Diagnostic copied')
            : L('复制脱敏诊断包', 'Copy diagnostic')}
        </button>
        <button
          className="icon-button"
          title={t.inspector.close}
          aria-label={t.inspector.close}
          onClick={close}
        >
          <X size={17} />
        </button>
      </header>
      <div className="modal-body">
        {copied === 'failed' && (
          <p role="alert" className="error">
            {L('复制失败，请检查剪贴板权限。', 'Copy failed. Check clipboard permissions.')}
          </p>
        )}
        <div>
          <div className="request-identity">
            <strong>{r.targetModel || r.slotId}</strong>
            <span className={'request-' + result.tone}>
              HTTP {r.statusCode} · {result.label}
            </span>
          </div>
          <p>
            {r.upstreamName} · {protocolLabel(t, r.protocol)} · {r.slotId} ·{' '}
            {new Date(r.timestamp).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US', { hour12: false })}
          </p>
          {r.clientName && (
            <p>
              {L('客户端', 'Client')} · {r.clientName}
              {r.clientKeyId && ' · …' + r.clientKeyId.slice(-6)}
            </p>
          )}
          <small>{r.id}</small>
        </div>
        {(diagnosis || r.errorMessage) && (
          <div className="request-diagnosis" data-tone={diagnosis?.tone}>
            {diagnosis && (
              <>
                <strong>{diagnosis.title}</strong>
                <p>{diagnosis.advice}</p>
              </>
            )}
            {r.errorMessage && <p className="request-message">{r.errorMessage}</p>}
          </div>
        )}
        {configure && configurationLinks(r).map(role=>(
          <button type="button" key={role} className="secondary-button" data-configure={role}
            onClick={()=>{close();configure(role,r.slotId,r.upstreamId);}}>
            {role==='image'?L('配置图片生成','Configure image generation'):
              role==='vision'?L('配置识图代读','Configure image reader'):
              role==='failure'?L('配置故障备援','Configure backup'):
              role==='guard'?L('调整等待时长','Adjust timeout'):
              role==='context'?L('调整上下文上限','Adjust context window'):
              L('配置联网搜索','Configure web search')} →
          </button>
        ))}
        <dl className="request-times">
          {speed !== undefined && <div><dt>{L('生成速度', 'Decode speed')}</dt><dd>{speed} tok/s</dd></div>}
          {effort && <div><dt>{L('思考档位', 'Effort')}</dt><dd>{effort}</dd></div>}
          <div>
            <dt>{L('总耗时', 'Duration')}</dt>
            <dd>{ms(r.totalMs)}</dd>
          </div>
          <div>
            <dt>{L('首字节', 'First byte')}</dt>
            <dd>{ms(r.ttfbMs)}</dd>
          </div>
          <div>
            <dt>{L('首次有效输出', 'First output')}</dt>
            <dd>{ms(r.firstOutputMs)}</dd>
          </div>
          {r.isStream && (
            <>
              <div>
                <dt title={L('从首次思考到首次有效输出或请求结束，含等待时间', 'From initial reasoning to first output or request end, including idle time')}>
                  {L('思考与等待', 'Thinking and wait')}
                </dt>
                <dd>{ms(r.thinkingMs)}</dd>
              </div>
              <div>
                <dt>{L('最长帧间停顿', 'Max stream gap')}</dt>
                <dd>{ms(r.maxIdleMs)}</dd>
              </div>
            </>
          )}
        </dl>
        <ImageDeliveryDetails record={r} />
        {!!r.billing?.length && <BillingDetails calls={r.billing} />}
        {r.usage && (
          <p>
            {r.usage.totalTokenCount.toLocaleString()} tokens ·{' '}
            {fill(t.inspector.inOut, { i: r.usage.promptTokenCount, o: r.usage.candidatesTokenCount })}
            {reference !== undefined && ' · ' + L('参考', 'Ref') + ' ~$' + reference.toLocaleString('en-US', { maximumFractionDigits: 6 })}
            {r.usage.thoughtsTokenCount ? ' · ' + L('思考 ', 'Reasoning ') + r.usage.thoughtsTokenCount : ''}
          </p>
        )}
        {r.hasToolResult && <p>{L('本次请求携带工具回执', 'This request includes a tool result')}</p>}
        <dl className="request-guards">
          {columns.map((name, i) => (
            <div key={name} title={fixText(MAIN[i]?.[0] ?? 'google_bearer_stripped')}>
              <dt>{name}</dt>
              <dd>{guarded(r, i) || '—'}</dd>
            </div>
          ))}
        </dl>
        <div>
          <h4>{t.inspector.sanitizerReport}</h4>
          {sanitized.length ? (
            sanitized.map((a, i) => (
              <div className="detail-item" key={i}>
                <span className="audit">
                  {repeatedToolCall(a) ? L('拦截重复工具调用', 'Repeated tool call blocked') : ruleName(a.rule)}
                  {a.count ? ` ×${a.count}` : ''}
                </span>
                <p>
                  {a.continuation
                    ? continuationReason(a.continuation.trigger, lang) +
                      ' · ' +
                      a.continuation.chars +
                      L(' 字', ' chars')
                    : recoveryDetail(a, lang)}
                </p>
              </div>
            ))
          ) : (
            <p className="muted">{t.inspector.noSanitizations}</p>
          )}
        </div>
        <div>
          <h4>{t.inspector.inbound}</h4>
          <p>
            {fill(t.inspector.images, { n: r.imageCount })} · {fill(t.inspector.tools, { n: r.toolCount })}
            {recordTurnCount(r) !== undefined ? ` · ${L(`${recordTurnCount(r)} 轮`, `${recordTurnCount(r)} turns`)}` : ''}
            {recordEstimatedInputTokens(r) !== undefined
              ? ` · ${L(`约 ${recordEstimatedInputTokens(r)!.toLocaleString()} input tokens`, `~${recordEstimatedInputTokens(r)!.toLocaleString()} input tokens`)}`
              : ''}
          </p>
          <pre>
            {JSON.stringify(
              'inboundSummary' in r && r.inboundSummary
                ? r.inboundSummary
                : {
                    statusCode: r.statusCode,
                    hasImages: r.hasImages,
                    imageCount: r.imageCount,
                    toolCount: r.toolCount,
                  },
              null,
              2,
            )}
          </pre>
        </div>
        <div>
          <h4>{t.inspector.failover}</h4>
          {r.failoverAttempts.length ? (
            r.failoverAttempts.map((a, i) => (
              <p key={i}>
                {a.upstreamId} / {a.model} · {a.statusCode || '—'}
                <br />
                {a.error}
              </p>
            ))
          ) : (
            <p className="muted">{t.inspector.noFailover}</p>
          )}
        </div>
      </div>
    </dialog>
  );
}
