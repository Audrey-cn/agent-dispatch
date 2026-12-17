import type { Slot, Target, Upstream } from '../api/client';
import { parseModelEffort } from '../../../core/src/sanitizer/effort';

export type FallbackRole = 'vision' | 'failure';
type Mode = 'global' | 'local' | 'off';

export function fallbackMode(slot: Slot, role: FallbackRole): Mode {
  // Older slots may contain both a local target and an inheritance checkbox.
  // Show the only route the gateway will actually consider.
  if (role === 'vision') {
    if (slot.visionFallback) return 'local';
    return slot.inheritVision === false ? 'off' : 'global';
  }
  if (slot.targets.length > 1) return 'local';
  return slot.inheritFailure === false ? 'off' : 'global';
}

export function changeFallbackMode(slot: Slot, role: FallbackRole, mode: Mode): Slot {
  const inherit = mode === 'global' ? undefined : false;
  if (role === 'vision') return {
    ...slot, inheritVision: inherit,
    visionFallback: mode === 'local' ? slot.visionFallback ?? { upstreamId: '', model: '' } : undefined,
  };
  return {
    ...slot, inheritFailure: inherit,
    targets: mode === 'local' ? slot.targets : slot.targets.slice(0, 1),
  };
}

export function sameDestination(a: Target, b: Target, upstreams: Upstream[], slotId: string) {
  const provider = (t: Target) => upstreams.find(u => u.id === t.upstreamId);
  const url = (t: Target) => provider(t)?.baseUrl?.replace(/\/+$/, '');
  const model = (t: Target) => parseModelEffort(t.model.trim() || provider(t)?.defaultModel || slotId).slotId;
  return (a.upstreamId === b.upstreamId || (!!url(a) && url(a) === url(b))) && model(a) === model(b);
}

interface Props {
  role: FallbackRole;
  mode: Mode;
  configured?: Target;
  active?: Target;
  slot: Slot;
  upstreams: Upstream[];
  zh: boolean;
  onChange: (mode: Mode) => void;
  onConfigure?: (role: FallbackRole) => void;
}

export function SlotFallbackMode({ role, mode, configured, active, slot, upstreams, zh, onChange, onConfigure }: Props) {
  const L = (cn: string, en: string) => zh ? cn : en;
  const vision = role === 'vision';
  const label = vision ? L('识图代读', 'Image reader') : L('故障备援', 'Failure backup');
  const primary = slot.targets[0];
  const status = !configured ? L('全局未配置，未生效', 'Global default not set · inactive')
    : primary && sameDestination(primary, configured, upstreams, slot.slotId)
      ? L('与主模型相同，未生效', 'Same as primary · inactive')
      : L('当前槽位无法使用此全局配置', 'Global default unavailable for this slot');
  return <div className="slot-policy">
    <label>
      <strong>{label}</strong>
      <select data-fallback-mode={role} value={mode} onChange={e => onChange(e.target.value as Mode)}>
        <option value="global">{L('跟随全局', 'Use global default')}</option>
        <option value="local">{L('单独指定', 'Use custom target')}</option>
        <option value="off">{L('关闭', 'Off')}</option>
      </select>
    </label>
    {mode === 'global' && <div className="slot-policy-status">
      {active
        ? <small data-inherited-vision={vision || undefined} data-inherited-failure={!vision || undefined}>
            {upstreams.find(u => u.id === active.upstreamId)?.name || active.upstreamId} · {active.model}
          </small>
        : <small>{status}</small>}
      {onConfigure && <button type="button" className="text-button" data-open-fallback={role}
        aria-label={zh ? '配置全局' + label : 'Configure global ' + label.toLowerCase()}
        onClick={() => onConfigure(role)}>{L('前往配置', 'Configure')}</button>}
    </div>}
    {mode === 'global' && active && !vision && <small>{L(
      '主模型明确限流或服务异常时，可向备援模型发送完整对话，最多一次。',
      'A rate limit or eligible server error may send the conversation to the backup once.',
    )}</small>}
  </div>;
}
