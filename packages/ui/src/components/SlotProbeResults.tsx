import { useI18n } from '../i18n';
import type { SlotProbeReport } from '../slot-probe';
import { describeVisionIssue, describeVisionProbe } from '../vision';

export function slotProbeNotice(zh: boolean, multimodal = true) {
  if (!multimodal) return zh ? '发送一条文字测试请求，可能计费。' : 'Sends one text test request. Charges may apply.';
  return zh ? '先测试文字，条件允许时再发送一张合成测试图。可能计费。'
    : 'Tests text first, then sends one synthetic test image when eligible. Charges may apply.';
}

export function SlotProbeResults({ report }: { report: SlotProbeReport }) {
  const { lang, t } = useI18n();
  const zh = lang === 'zh';
  const { text, vision } = report;
  const skipped = {
    'manual-off': zh ? '该模型已手动关闭原生识图，且没有配置视觉分工。' : 'Native vision is manually disabled, and no vision relay is configured.',
    placeholders: zh ? '供应商使用图片占位，且没有配置视觉分工。' : 'The provider uses image placeholders, and no vision relay is configured.',
    'text-failed': zh ? '文字测试未通过，已跳过图片请求。' : 'The text test failed, so the image request was skipped.',
    unavailable: zh ? '该槽位当前无法运行图片测试。' : 'The image test is currently unavailable for this slot.',
  };
  const result = (step: typeof text, image: boolean) => {
    if (!step.result) return <p className="error">{step.error}</p>;
    const r = step.result;
    const status = r.capabilities?.visionStatus ?? 'inconclusive';
    const passed = r.ok && (image ? status === 'native_verified' || status === 'relayed_verified'
      : !!r.replyPreview?.trim() || !!r.capabilities?.toolCallSupported);
    const issue = image ? describeVisionIssue(r, zh) : '';
    return <>
      <div className="picker-toolbar">
        <span className={'mini-tag ' + (passed ? 'green' : r.ok ? 'amber' : 'error')}>
          {passed ? t.v23.test.passed : r.ok ? (zh ? '通路有响应' : 'Route responded') : t.v23.test.failed}
        </span>
        <span className="tabular-nums">{t.v23.test.latency} · {Math.round(r.totalMs)} {t.inspector.ms}</span>
      </div>
      {image && <p>{[describeVisionProbe(status, zh), issue].filter(Boolean).join(' · ')}</p>}
      {!image && r.ok && !passed && <p>{zh ? '收到上游响应，但没有最终文字或工具调用。' : 'The provider responded without final text or a tool call.'}</p>}
      {!r.ok && <p className="error">{r.attempts.map(a => a.error).filter(Boolean).join(' / ') || issue || t.v23.test.failed}</p>}
      <details className="disclosure">
      <summary>{zh ? '查看测试详情' : 'View test details'}</summary>
      {r.visionDirect && <p data-vision-direct>{zh ? '本次仅用合成图直测主模型，日常收图方式见「图片处理」。'
        : 'This test sent a synthetic image directly to the primary model. See Image handling for normal delivery settings.'}</p>}
      {!image && <div className="test-modal-caps">{([
        [zh ? '工具调用' : 'Tool calls', r.capabilities?.toolCallSupported],
        [zh ? '思考链' : 'Thinking chain', r.capabilities?.thinkingDetected],
      ] as const).map(([label, ok]) => <span key={label} className={ok ? 'on' : ''}>{label} {ok
        ? (zh ? '已检测到' : 'Detected') : (zh ? '未检测到' : 'Not detected')}</span>)}</div>}
      <div><h4>{t.v23.test.reply}</h4><pre>{r.replyPreview || t.v23.test.none}</pre></div>
      </details>
    </>;
  };
  return <div role="status">
    <section><h4>{zh ? '文字测试' : 'Text test'}</h4>{result(text, false)}</section>
    <section><h4>{zh ? '图片测试' : 'Image test'}</h4>{'skipped' in vision
      ? <p>{skipped[vision.skipped]}</p>
      : result(vision, true)}</section>
  </div>;
}
