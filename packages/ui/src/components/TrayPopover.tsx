import { useEffect, useState } from 'react';
import { gatewayLabel } from '../gateway-state';
import { Activity, Box, Layers, ExternalLink } from 'lucide-react';
import type { DispatchAdminClient, Routes, Takeover, Upstream } from '../api/client';
import { getDict, useLang, type Lang } from '../i18n';
import { isGroup } from '../orchestration';
import { DispatchLogo } from './DispatchLogo';

export interface TrayPopoverProps {
  routes: Routes;
  upstreams: Upstream[];
  client?: DispatchAdminClient | null;
  takeover: Takeover | null;
  port?: number;
  selectPrimary: (slot: Routes['slots'][number], upstreamId: string) => Promise<void>;
  restore?: () => void;
  onToggleTakeover?: () => void;
  switching?: boolean;
  lang?: Lang;
}

export default function TrayPopover({
  routes,
  upstreams,
  client,
  takeover,
  port,
  selectPrimary,
  restore,
  onToggleTakeover,
  switching,
  lang,
}: TrayPopoverProps) {
  const contextLang = useLang();
  const activeLang = lang ?? contextLang;
  const t = getDict(activeLang);
  const L = (zh: string, en: string) => (activeLang === 'zh' ? zh : en);
  const bridged = takeover?.status === 'bridged';
  const [metrics, setMetrics] = useState<Awaited<ReturnType<DispatchAdminClient['inspectorWindow']>>>();
  useEffect(() => {
    setMetrics(undefined);
    if (!client || !port) return;
    let disposed = false, pending = false;
    const update = async () => {
      if (pending || document.hidden) return;
      pending = true;
      const next = await client.inspectorWindow().catch(() => undefined);
      if (!disposed) setMetrics(next);
      pending = false;
    };
    void update();
    const timer = window.setInterval(update, 2000);
    document.addEventListener('visibilitychange', update);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', update);
    };
  }, [client, port]);
  const toggleAction = onToggleTakeover ?? restore;

  return (
    <div className="tray">
      <header className="tray-header drag-region">
        <div className="brand-mark brand-mark-raw" style={{ width: 28, height: 28 }}>
          <DispatchLogo size={28} />
        </div>
        <div>
          <strong>Dispatch {port && <span className="success">● {t.tray.running}</span>}</strong>
          <small className="brand-tag">{gatewayLabel(takeover, activeLang)}</small>
        </div>
      </header>
      <div className="tray-body">
        <div className="section-heading">
          <h3>{t.tray.slots}</h3>
          <span className={'mini-tag ' + (port ? 'green' : 'amber')}>
            {port ? t.tray.instant : L('网关未连接', 'Disconnected')}
          </span>
        </div>
        <div className="tray-slots">
          {routes.slots.map((s) => (
            <div className="tray-slot" key={s.slotId}>
              <span className={isGroup(s) ? 'tray-glyph team' : 'tray-glyph'}>
                {isGroup(s) ? <Layers size={15} /> : <Box size={15} />}
              </span>
              <div>
                <strong title={s.displayName}>{s.displayName}</strong>
                <small title={s.targets[0]?.model || s.slotId}>{s.targets[0]?.model || s.slotId}</small>
              </div>
              <select
                aria-label={`${s.displayName} ${t.tray.primaryUpstream}`}
                disabled={switching || !port}
                value={s.targets[0]?.upstreamId || ''}
                onChange={(e) => void selectPrimary(s, e.target.value)}
              >
                <option value="" disabled>
                  {t.tray.selectUpstream}
                </option>
                {s.targets[0] && !upstreams.some((u) => u.enabled && u.id === s.targets[0]?.upstreamId) && (
                  <option disabled value={s.targets[0].upstreamId}>
                    {L('供应商不可用', 'Provider unavailable')}
                  </option>
                )}
                {upstreams
                  .filter((u) => u.enabled)
                  .map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.name}
                    </option>
                  ))}
              </select>
            </div>
          ))}
          {!routes.slots.length && <p className="muted">{t.tray.noSlots}</p>}
        </div>
      </div>
      <div className="tray-footer">
        <div className="tray-metrics">
          <span>
            <Activity size={13} /> {t.tray.last5min}
          </span>
          <strong>
            {metrics?.requests ?? '—'} <small>{t.tray.requests}</small>
          </strong>
          <strong>
            {metrics?.firstOutputMs == null ? '—' : metrics.firstOutputMs + ' ms'}{' '}
            <small>{L('平均首输出', 'Avg output')} · n={metrics?.samples ?? '—'}</small>
          </strong>
          <strong>
            {metrics?.fixes ?? '—'} <small>{t.tray.sanitizations}</small>
          </strong>
        </div>
        <div className="tray-actions" style={{ alignItems: 'center' }}>
          {toggleAction && (
            <button
              className="secondary-button"
              disabled={switching || takeover?.configInvalid}
              onClick={toggleAction}
            >
              {takeover?.status === 'external_drift' ? L('核对配置…', 'Review configuration…') : bridged ? L('恢复配置…', 'Restore…') : L('开启接管…', 'Enable bridge…')}
            </button>
          )}
          <button
            className="primary-button"
            style={{ flex: 'none' }}
            onClick={() => {
              if (window.dispatchDesktop) void window.dispatchDesktop.openDeck();
              else {
                const u = new URL(location.href);
                u.searchParams.delete('mode');
                window.open(u.href, '_blank', 'noopener');
              }
            }}
          >
            <ExternalLink size={14} /> {t.tray.openDeck}
          </button>
        </div>
      </div>
    </div>
  );
}
