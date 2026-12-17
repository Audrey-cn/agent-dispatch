import { useEffect, useRef, useState } from 'react';
import type { ModelCapabilityRecord, ProbeResult, Routes, Target, Upstream } from '../api/client';
import ModelSelect from './ModelSelect';
import {
  canProbeVisionModel, describeVisionIssue, nativeVisionRecord, recommendVisionRelay, sameVisionTarget, suggestVisionProbe,
  visionEvidenceLabel, visionProbeOutcome, visionProviderAvailable,
} from '../vision';
import './vision-fallback.css';

interface VisionFallbackProps {
  primary: Target;
  nativeEnabled: boolean;
  single?: { mode: 'local' | 'global' | 'off'; active?: Target; prefersNative: boolean };
  automatic?: { enabled: boolean; set: (enabled: boolean) => void };
  nativeOverride?: boolean;
  onUseNative?: () => void;
  onProbeVision?: (target: Target) => Promise<ProbeResult>;
  value?: Target;
  onChange: (next?: Target) => void;
  upstreams: Upstream[];
  routes: Routes;
  capabilities: ModelCapabilityRecord[];
  issue?: string;
  zh: boolean;
}

type ProbeState = {
  target: Target;
  detail?: string;
  status: 'pending' | ReturnType<typeof visionProbeOutcome>;
};

export function VisionFallbackEditor(props: VisionFallbackProps) {
  const { primary, upstreams, nativeOverride } = props;
  if (!primary.upstreamId || !primary.model.trim()) return null;
  // A route or connection change invalidates the visible result of the previous direct test.
  const connection = upstreams.map(u => [u.id, u.protocol, u.baseUrl, u.apiKeyMasked, u.hasApiKey,
    u.apiKeyCount, u.allowUnauthenticated, u.enabled, u.repair, u.sanitizer.downgradeImagesToText]);
  return <VisionFallbackSettings key={JSON.stringify([primary.upstreamId, primary.model, props.single?.mode, nativeOverride, connection])} {...props} />;
}

function VisionFallbackSettings({ primary, single, nativeEnabled, automatic, nativeOverride, onUseNative, onProbeVision, value,
  onChange, upstreams, routes, capabilities, issue, zh }: VisionFallbackProps) {
  const advanced = useRef<HTMLDetailsElement>(null);
  const activeProbe = useRef<ProbeState | undefined>(undefined);
  const [probe, setProbe] = useState<ProbeState>();
  useEffect(() => () => { activeProbe.current = undefined; }, []);
  const L = (cn: string, en: string) => zh ? cn : en;
  const upstream = (target: Target) => upstreams.find(u => u.id === target.upstreamId);
  const recipient = (target: Target) => (upstream(target)?.name ?? target.upstreamId) + ' / ' + target.model;
  const profile = (target: Target) => nativeVisionRecord(target, capabilities);
  const primaryProvider = upstream(primary);
  const primaryProfile = profile(primary);
  const manuallyOff = nativeOverride === false || (nativeOverride === undefined &&
    primaryProfile?.imageEvidence === 'manual' && !primaryProfile.supportsImages);
  const rejected = primaryProfile?.imageEvidence === 'rejected' && nativeOverride !== true;
  const primaryProbe = probe && sameVisionTarget(primary, probe.target) ? probe : undefined;
  const confirmed = !manuallyOff && !rejected && (nativeOverride === true || primaryProfile?.supportsImages === true);
  const available = visionProviderAvailable(primaryProvider);
  const showNative = single ? single.prefersNative : available && nativeEnabled && confirmed && !value;
  const canEnableNative = available && ((!nativeEnabled && confirmed) || (single && manuallyOff)) && !!onUseNative;
  const proposeRelay = single ? single.mode === 'local' && !value?.upstreamId : !value && !showNative && !canEnableNative;
  const recommended = proposeRelay ? recommendVisionRelay(primary, upstreams, capabilities, routes) : undefined;
  const candidate = !automatic?.enabled && proposeRelay && !recommended && onProbeVision
    ? suggestVisionProbe(primary, upstreams, routes, capabilities) : undefined;
  const canProbePrimary = !automatic?.enabled && (!value || single) && available && !!onProbeVision && !manuallyOff && !confirmed && canProbeVisionModel(primary.model);
  const configured = value && value.upstreamId && value.model.trim() ? value : undefined;
  const canCheckReader = configured && onProbeVision && visionProviderAvailable(upstream(configured)) &&
    canProbeVisionModel(configured.model) && profile(configured)?.imageEvidence !== 'manual';
  const pending = probe?.status === 'pending';
  const testingCandidate = !value?.upstreamId && !!probe && !primaryProbe && pending;
  const probeCandidate = testingCandidate ? probe.target : candidate;
  const manualOnly = !single && !automatic?.enabled && proposeRelay && !recommended && !probeCandidate && !canProbePrimary;
  const relayTitle = L('指定代读模型', 'Choose a relay model');
  const relayDisclosure = L(
    '启用代读时会发送本轮图片和最多 600 字的问题，通常多调用 1 次。',
    'The reader gets current images and up to 600 characters of the question. A relay will usually add one call.',
  );
  const testDisclosure = L('每次检测仅发送一张合成图，可能计费。', 'Sends one synthetic test image in a single call. Charges may apply.');
  const crossProvider = (target: Target) => target.upstreamId !== primary.upstreamId && <> · {L('其他供应商', 'Different provider')}</>;
  const evidence = (target: Target) => visionEvidenceLabel(target.model, profile(target), zh,
    sameVisionTarget(target, primary) ? nativeOverride : undefined);

  function changeRelay(next?: Target) {
    activeProbe.current = undefined;
    if (!next && advanced.current) advanced.current.open = false;
    setProbe(undefined);
    onChange(next);
  }

  function chooseRelay() {
    if (advanced.current) advanced.current.open = true;
    changeRelay({ upstreamId: '', model: '' });
  }

  async function verify(target: Target) {
    if (!onProbeVision || activeProbe.current) return;
    const request: ProbeState = { target, status: 'pending' };
    activeProbe.current = request;
    setProbe(request);
    let status: ProbeState['status'];
    let detail: string | undefined;
    try {
      const result = await onProbeVision(target);
      status = visionProbeOutcome(result);
      detail = describeVisionIssue(result, zh);
    } catch (error) {
      status = 'failed';
      detail = error instanceof Error && error.message !== '409' ? error.message : undefined;
    }
    if (activeProbe.current !== request) return;
    activeProbe.current = undefined;
    setProbe({ target, status, detail });
  }

  const primaryStatus = !available
    ? primaryProvider?.sanitizer.downgradeImagesToText
      ? L('供应商已开启图片占位。', 'This provider replaces images with placeholders.')
      : L('供应商不可用', 'Provider unavailable')
    : showNative
      ? [L('优先原生识图', 'Native vision first'), evidence(primary),
        (single?.active || (configured && !issue)) && L('仅在明确拒收图片后代读', 'Reader only after explicit image rejection'),
      ].filter(Boolean).join(' · ')
      : confirmed && !nativeEnabled
        ? L('支持原生识图，当前槽位未开启。', 'Native vision verified but not enabled for this slot.')
        : evidence(primary);
  return (
    <section className="full" data-vision-fallback tabIndex={-1}>
      {single ? <>
        <small data-primary-vision>{primaryStatus}</small>
        {configured && <small data-vision-recipient>
          {L('独立代读', 'Custom reader')} · {recipient(configured)} · {evidence(configured)}
        </small>}
        {(single.active || configured) && <small>{relayDisclosure}</small>}
      </> : <>
        <strong>{L('图片处理', 'Image handling')}</strong>
        {configured ? <>
          <small data-vision-recipient>{L('收图', 'Receives images')} · {recipient(configured)} · {evidence(configured)}</small>
          <small>{relayDisclosure}</small>
        </> : value ? <small>{L('选择代读供应商和模型以完成设置。', 'Choose a relay provider and model to finish setup.')}</small>
          : showNative ? <small data-vision-recipient>
            {L('由主模型收图', 'Primary model receives images')} · {recipient(primary)} · {evidence(primary)}
          </small>
          : <small>{primaryProvider?.sanitizer.downgradeImagesToText
            ? L('主模型供应商会把图片替换成文字占位符。', 'The primary provider replaces images with text placeholders.')
            : <>{nativeEnabled && available && !rejected && !manuallyOff
              ? L('允许主模型收图', 'Image delivery allowed') : L('主模型', 'Primary model')} · {recipient(primary)} · {
              !available ? L('供应商不可用', 'Provider unavailable') : evidence(primary)
            }</>}</small>}
      </>}
      {!single && automatic?.enabled && <small data-vision-auto-note>{L(
        '保存后自动发送一张合成图验证主模型，可能计费。通过后启用原生识图。',
        'Saving runs one synthetic image check. Charges may apply. A pass enables native vision.',
      )}</small>}
      {canEnableNative && <button type="button" className="secondary-button vision-action" onClick={onUseNative}>
        {manuallyOff ? L('手动确认此模型支持识图', 'Confirm native vision for this model') : L('让主模型收图', 'Use primary model for images')}
      </button>}
      {recommended && !testingCandidate && <div className="vision-recommendation">
        <small>{L('推荐代读', 'Recommended relay')} · {recipient(recommended)} · {evidence(recommended)}{crossProvider(recommended)}</small>
        <small>{relayDisclosure}</small>
        <button type="button" className="secondary-button" data-vision-recommend disabled={pending} onClick={() => changeRelay(recommended)}>
          {L('使用推荐代读', 'Use recommended relay')}
        </button>
      </div>}
      {(canProbePrimary || probeCandidate) && <small>{testDisclosure}</small>}
      {probeCandidate && <div className="vision-recommendation">
        <small>{L('待验证的代读模型', 'Relay candidate')} · {recipient(probeCandidate)}{crossProvider(probeCandidate)}</small>
      </div>}
      {(manualOnly || canProbePrimary || probeCandidate) && <div className="vision-actions">
        {canProbePrimary && <button type="button" className={recommended || (rejected && probeCandidate) ? 'text-button' : 'secondary-button'}
          data-vision-probe-primary disabled={pending} onClick={() => void verify(primary)}>
          {primaryProbe?.status === 'pending' ? L('正在验证…', 'Testing…')
            : rejected ? L('复测主模型', 'Retest primary model') : L('验证主模型', 'Test primary model')}
        </button>}
        {probeCandidate && <button type="button" className={canProbePrimary && !rejected ? 'text-button' : 'secondary-button'}
          data-vision-probe-relay disabled={pending} onClick={() => void verify(probeCandidate)}>
          {testingCandidate ? L('正在检测…', 'Testing…') : L('检测代读模型', 'Test relay model')}
        </button>}
        {manualOnly && <button type="button" className="secondary-button"
          data-vision-choose onClick={chooseRelay}>{relayTitle}</button>}
      </div>}
      {pending && <small className="vision-live-status" role="status">{L('正在检测', 'Testing')} · {recipient(probe.target)}</small>}
      {probe && !pending && (probe.status !== 'verified' || profile(probe.target)?.imageEvidence !== 'verified') && <small role="status">
        {recipient(probe.target)} · {profile(probe.target)?.imageEvidence === 'rejected' ? evidence(probe.target)
          : probe.status === 'verified' ? L('当前能力档案尚未确认识图。', 'The current capability record has no vision confirmation.')
          : probe.detail || (probe.status === 'inconclusive' ? L('未能验证识图。', 'Vision could not be verified.')
            : L('检测失败，可稍后重试。', 'Test failed. Try again later.'))}
      </small>}
      {!single && <details className="disclosure" data-vision-advanced ref={advanced} hidden={manualOnly}>
        <summary>{L('图片高级设置', 'Advanced image settings')}</summary>
        <div className="disclosure-body">
          {automatic && <label className="vision-actions">
            <input type="checkbox" data-vision-auto checked={automatic.enabled}
              onChange={e => automatic.set(e.target.checked)} />
            {L('本次保存后自动检测主模型识图', 'Check primary vision automatically after this save')}
          </label>}
          {!manualOnly && <button type="button" className="text-button" data-vision-toggle
            data-vision-choose={value ? undefined : true}
            onClick={() => value ? changeRelay(undefined) : chooseRelay()}>
            {value ? L('关闭图片代读', 'Turn off image relay') : relayTitle}
          </button>}
        </div>
      </details>}
      {value && <>
        <div className="form-grid">
          <label>
            {L('代读供应商', 'Vision provider')}
            <select data-vision-provider value={value.upstreamId}
              onChange={e => changeRelay({ upstreamId: e.target.value, model: '' })}>
              <option value="" disabled>{L('选择供应商', 'Choose a provider')}</option>
              {value.upstreamId && !upstreams.some(u => u.id === value.upstreamId) &&
                <option value={value.upstreamId} disabled>{value.upstreamId}</option>}
              {upstreams.map(u => <option key={u.id} value={u.id} disabled={!visionProviderAvailable(u)}>
                {u.name}{u.sanitizer.downgradeImagesToText ? L('（图片占位）', ' (image placeholders)')
                  : visionProviderAvailable(u) ? '' : L('（不可用）', ' (unavailable)')}
              </option>)}
            </select>
          </label>
          <div className="group-model-field">
            <span>{L('代读模型', 'Vision model')}</span>
            <ModelSelect key={value.upstreamId} value={value.model}
              upstreamId={value.upstreamId} upstreams={upstreams} routes={routes}
              ariaLabel={L('代读模型', 'Vision model')} zh={zh}
              allowEmptyDefault emptyDefaultLabel={L('选择模型', 'Choose a model')}
              onChange={model => changeRelay({ ...value, model })} />
          </div>
        </div>
        {canCheckReader && configured && <>
          <small>{testDisclosure}</small>
          <button type="button" className="text-button" data-vision-probe-reader disabled={pending}
            onClick={() => void verify(configured)}>
            {pending ? L('正在检测…', 'Testing…') : L('检测所选代读模型', 'Test selected reader')}
          </button>
        </>}
        <small>{L('会话历史和工具定义留在主模型通路。代读失败时停止本次请求。',
          'History and tool definitions stay on the primary route. The request stops if the relay fails.')}</small>
      </>}
      {!!issue && <small className="error" role="status">{issue}</small>}
    </section>
  );
}
