import type { RecordEntry } from '../../api/client';
import { useI18n } from '../../i18n';

export function ImageDeliveryDetails({ record }: { record: RecordEntry }) {
  const { lang } = useI18n();
  const L = (zh: string, en: string) => lang === 'zh' ? zh : en;
  const audits = record.sanitizations;
  const deliveries = audits.flatMap(audit => audit.delivery ? [audit.delivery] : []);
  const relays = audits.filter(audit => audit.rule === 'vision_relayed');
  const failures = audits.filter(audit => audit.rule === 'vision_relay_failed');
  const skipped = audits.filter(audit => ['history_images_pruned', 'history_images_omitted', 'image_blocked', 'image_route_skipped'].includes(audit.rule));
  const calls = record.billing?.filter(call => !call.skipped);
  const blockedLocally = !deliveries.length && skipped.some(audit => audit.rule === 'image_blocked');
  if (!record.imageCount && !deliveries.length && !relays.length && !failures.length && !skipped.length) return null;

  const count = (n?: number) => n ?? L('未知', 'Unknown');
  return (
    <section aria-labelledby="image-delivery-title">
      <h4 id="image-delivery-title">{L('图片流向', 'Image delivery')}</h4>
      <p>
        {L('本次接收', 'Images received')} · {record.imageCount}
        {' · '}{L('上游调用次数', 'Upstream calls')} · {count(calls?.length ?? (blockedLocally ? 0 : undefined))}
      </p>
      {deliveries.map((delivery, i) => {
        const provider = calls?.find(call => call.upstreamId === delivery.upstreamId)?.upstreamName ?? delivery.upstreamId;
        return <p key={i} className="detail-item">
          <strong>{provider} / {delivery.model}</strong><br />
          {L('发送图片', 'Images sent')} · {delivery.sent}
          {' · '}{L('替换为占位符', 'Replaced by placeholders')} · {delivery.omitted}
        </p>;
      })}
      {relays.map((audit, i) => <p key={i}>
        {audit.cached ? L('复用已缓存的图片描述', 'Reused cached descriptions')
          : L('代读并生成图片描述', 'Images described by relay')}
        {' · '}{count(audit.count)}
      </p>)}
      {skipped.map((audit, i) => <p key={i}>
        {audit.rule === 'image_blocked' ? L('图片被拦截', 'Blocked images')
          : audit.rule === 'image_route_skipped' ? L('跳过未确认识图能力的线路', 'Routes skipped without confirmed vision')
          : audit.rule === 'history_images_omitted' ? L('未代读的历史图片已省略', 'Historical images omitted without relay')
            : L('超出保留范围的历史图片', 'Historical images outside the retention limit')}
        {' · '}{count(audit.count)}
      </p>)}
      {!!failures.length && <p className="error">{L('图片代读失败', 'Vision relay failed')}</p>}
      {!calls && !blockedLocally && <p>{L('调用费用未知', 'Unknown call costs')}</p>}
    </section>
  );
}
