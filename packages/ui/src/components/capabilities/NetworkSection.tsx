import { CheckCircle2, Globe } from 'lucide-react';
import type { NetworkMode, Upstream } from '../../api/client';
import { IconNetworkRoute } from '../DispatchIcons';
import { CapabilityHeader } from './CapabilityHeader';
import type { NetResult, SectionKey } from './shared';

export function NetworkSection({
  zh,
  openKey,
  toggle,
  networkStatus,
  noProviders,
  enabledUpstreams,
  netBenchmarking,
  handleNetBenchmarkAll,
  netResults,
  netRowBusy,
  handleSetNetworkMode,
  handleApplyAllRecommendedNet,
  upstreams,
  onGoUpstreams,
  setOpenKey,
}: {
  zh: boolean;
  openKey: SectionKey | null;
  toggle: (key: SectionKey) => void;
  networkStatus: string;
  noProviders: string;
  enabledUpstreams: Upstream[];
  netBenchmarking: boolean;
  handleNetBenchmarkAll: () => Promise<void>;
  netResults: Record<string, NetResult>;
  netRowBusy: Record<string, boolean>;
  handleSetNetworkMode: (upstreamId: string, mode: NetworkMode) => Promise<void>;
  handleApplyAllRecommendedNet: () => Promise<void>;
  upstreams: Upstream[];
  onGoUpstreams: () => void;
  setOpenKey: (key: SectionKey) => void;
}) {
  const busy = netBenchmarking || Object.values(netRowBusy).some(Boolean);
  return (
    <section className="cap-accordion">
      <CapabilityHeader
        section="network"
        expanded={openKey === 'network'}
        onToggle={toggle}
        icon={<IconNetworkRoute size={18} />}
        title={zh ? '网络与代理' : 'Network & proxy'}
        description={zh ? '按供应商选择直连或系统代理' : 'Choose a direct connection or system proxy per provider'}
        status={networkStatus || noProviders}
        action={
          <button
            type="button"
            className="secondary-button"
            disabled={busy || !enabledUpstreams.length}
            onClick={() => { setOpenKey('network'); void handleNetBenchmarkAll(); }}
          >
            {netBenchmarking ? (zh ? '测速中…' : 'Testing…') : (zh ? '对比测速' : 'Benchmark')}
          </button>
        }
      />
      {openKey === 'network' && (
        <div className="cap-accordion-body" id="cap-network">
          <details className="cap-help">
            <summary>{zh ? '如何选择直连或系统代理？' : 'When should I use a proxy?'}</summary>
            <div className="cap-compat-grid">
              <div className="cap-compat-item">
                <CheckCircle2 size={14} style={{ color: 'var(--ok)', flex: 'none', marginTop: 1 }} />
                <div>
                  <strong>{zh ? '什么时候选「强制直连」？' : 'When to use Direct?'}</strong>
                  <small className="muted">
                    {zh
                      ? 'DeepSeek、火山方舟、智谱、MiniMax、硅基流动等国内接口——绕开本机代理，避免被节点阻断或平白多绕一圈超高延迟。'
                      : 'Domestic endpoints (DeepSeek, Volcengine, Zhipu, MiniMax) — bypasses proxy to avoid blocks & extra latency.'}
                  </small>
                </div>
              </div>
              <div className="cap-compat-item">
                <Globe size={14} style={{ color: 'var(--accent)', flex: 'none', marginTop: 1 }} />
                <div>
                  <strong>{zh ? '什么时候选「本机系统代理」？' : 'When to use System Proxy?'}</strong>
                  <small className="muted">
                    {zh
                      ? 'Google Gemini、OpenAI、Anthropic、Agnes 等海外接口——自动读取 macOS / Windows 系统代理，无需开启全局 TUN。'
                      : 'Overseas APIs (Gemini, OpenAI, Anthropic) — automatically uses OS HTTP/HTTPS proxy without TUN.'}
                  </small>
                </div>
              </div>
            </div>
          </details>
          {enabledUpstreams.length === 0 ? (
            <div className="cap-empty">
              <span className="muted">{noProviders}</span>
              <button className="secondary-button" onClick={onGoUpstreams}>{zh ? '管理供应商' : 'Manage providers'}</button>
            </div>
          ) : (
            <>
              <div className="guard-table">
                <div className="guard-table-head">
                  <span>{zh ? '供应商' : 'Provider'}</span>
                  <span>{zh ? '出站网络模式' : 'Outbound Mode'}</span>
                  <span>{zh ? '直连延迟' : 'Direct RTT'}</span>
                  <span>{zh ? '代理延迟' : 'Proxy RTT'}</span>
                  <span style={{ textAlign: 'right' }}>{zh ? '建议' : 'Advice'}</span>
                </div>
                {enabledUpstreams.map(u => {
                  const mode: NetworkMode = u.networkMode ?? 'auto';
                  const res = netResults[u.id];
                  const adv = res?.advice;
                  const needsSwitch = Boolean(adv?.recommended && adv.recommended !== mode);
                  const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(u.baseUrl);
                  return (
                    <div key={u.id} className="guard-table-row">
                      <div style={{ minWidth: 0 }}>
                        <strong style={{ display: 'block', fontSize: 12.5, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          {u.name}
                        </strong>
                        <span className="muted" style={{ fontSize: 10.5, display: 'block', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          {u.baseUrl}
                        </span>
                      </div>

                      <select
                        aria-label={zh ? `${u.name} 出站网络模式` : `${u.name} network mode`}
                        value={mode}
                        disabled={busy || !u.removeRevision}
                        onChange={e => void handleSetNetworkMode(u.id, e.target.value as NetworkMode)}
                        style={{ padding: '5px 26px 5px 8px', fontSize: 11.5 }}
                      >
                        <option value="auto">{zh ? '自动（默认）' : 'Auto (Default)'}</option>
                        <option value="direct">{zh ? '强制直连（绕过代理）' : 'Direct (Bypass Proxy)'}</option>
                        <option value="system-proxy">{zh ? '本机系统代理（免 TUN）' : 'System Proxy (No TUN)'}</option>
                      </select>

                      <span className="tabular-nums" style={{ fontSize: 11.5, color: adv ? (adv.directOk ? 'var(--ok)' : 'var(--danger)') : (res?.ok ? 'var(--ok)' : 'var(--muted)') }}>
                        {adv ? (adv.directOk ? `${adv.directMs ?? '—'}ms` : (zh ? '不可达' : 'Fail')) : (res ? `${res.latencyMs}ms` : '—')}
                      </span>

                      <span className="tabular-nums" style={{ fontSize: 11.5, color: adv ? (adv.proxyOk ? 'var(--accent)' : 'var(--danger)') : 'var(--muted)' }}>
                        {adv
                          ? (adv.proxyOk ? `${adv.proxyMs ?? '—'}ms` : (zh ? '不可达' : 'Fail'))
                          : isLocal
                            ? (zh ? '本地免代理' : 'Localhost')
                            : res
                              ? (zh ? '未检出系统代理' : 'No OS proxy')
                              : '—'}
                      </span>

                      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                        {netRowBusy[u.id] ? (
                          <span className="mini-tag">{zh ? '保存中…' : 'Saving…'}</span>
                        ) : needsSwitch && adv?.recommended ? (
                          <button
                            type="button"
                            className="primary-button"
                            style={{ padding: '4px 8px', fontSize: 11 }}
                            disabled={busy}
                            onClick={() => void handleSetNetworkMode(u.id, adv.recommended!)}
                          >
                            {adv.recommended === 'direct' ? (zh ? '切直连' : 'Direct') : (zh ? '切代理' : 'Proxy')}
                          </button>
                        ) : res ? (() => {
                          const authCode = !res.ok && res.error ? /\b(401|403)\b/.exec(res.error)?.[1] : undefined;
                          const label = res.ok
                            ? (zh ? '正常' : 'OK')
                            : authCode
                              ? (zh ? `密钥失效 (${authCode})` : `Auth ${authCode}`)
                              : (zh ? '不可达' : 'Unreachable');
                          const tip = res.note || res.error || (res.ok
                            ? (zh ? '当前链路连通正常' : 'Network reachable')
                            : authCode
                              ? (zh ? `网络已连通（${res.latencyMs}ms），但上游返回 HTTP ${authCode}，请检查或更换 API 密钥` : `Network reachable (${res.latencyMs}ms), but upstream returned HTTP ${authCode} — check or renew API key`)
                              : (zh ? '当前网络不可达，请尝试切换直连或系统代理并核对地址/密钥' : 'Unreachable — try switching direct/proxy or check URL/key'));
                          return (
                            <span
                              className={'mini-tag ' + (res.ok ? 'green' : authCode ? 'amber' : 'error')}
                              data-tooltip={tip}
                            >
                              {label}
                            </span>
                          );
                        })() : (
                          <span className="muted" style={{ fontSize: 12 }}>—</span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              {Object.entries(netResults).some(([id, r]) => r.advice?.recommended && r.advice.recommended !== (upstreams.find(u => u.id === id)?.networkMode ?? 'auto')) && (
                <div className="cap-footer-bar">
                  <span className="muted" style={{ fontSize: 12 }}>
                    {zh ? '检测到更优出站链路，可一键应用全部推荐模式。' : 'Faster routes detected; apply all recommendations in one click.'}
                  </span>
                  <button type="button" className="primary-button" disabled={busy} onClick={() => void handleApplyAllRecommendedNet()}>
                    {zh ? '一键全部应用推荐' : 'Apply All Recommended'}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
