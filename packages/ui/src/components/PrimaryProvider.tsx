import type { Slot, Upstream } from '../api/client';
import { parseModelEffort } from '../../../core/src/sanitizer/effort';

export type ChangePrimary = (slot: Slot, upstreamId: string, model: string) => Promise<void>;

export function PrimaryProvider({ slot, upstreams, zh, tray = false, disabled, choose }: {
  slot: Slot;
  upstreams: Upstream[];
  zh: boolean;
  tray?: boolean;
  disabled: boolean;
  choose: ChangePrimary;
}) {
  const current = slot.targets[0];
  const provider = upstreams.find(u => u.id === current?.upstreamId);
  const name = provider?.name || current?.upstreamId;
  const model = current?.model || provider?.defaultModel || slot.slotId;
  const label = (source: string, id: string) => source + ' · ' + parseModelEffort(id).slotId;
  const unavailable = zh ? '供应商不可用' : 'Provider unavailable';
  const title = name ? label(name, model) : unavailable;
  const currentLabel = provider?.enabled || !name ? title : title + ' · ' + unavailable;
  // A supplier can have several targets. The gateway promotes its first binding.
  const alternatives = current ? upstreams.flatMap(u => {
    if (!u.enabled || u.id === current.upstreamId) return [];
    const bound = slot.targets.find(t => t.upstreamId === u.id);
    if (!bound && !(current.model && current.model === u.defaultModel)) return [];
    const id = bound?.model || u.defaultModel || slot.slotId;
    return [{ id: u.id, model: id, text: label(u.name || u.id, id) }];
  }) : [];
  const heading = zh ? '主供应商' : 'Primary provider';
  if (!current || !alternatives.length) {
    const value = (
      <span data-primary-static="" title={currentLabel}>
        {tray ? (provider?.enabled ? name : unavailable) : currentLabel}
      </span>
    );
    return tray ? value : (
      <div className="pick-primary">
        <span className="work-label"><strong>{heading}</strong></span>
        {value}
      </div>
    );
  }

  const select = (
    <select
      aria-label={(tray ? slot.displayName + ' · ' : '') + (zh ? '切换主供应商' : 'Change primary provider')}
      title={currentLabel}
      disabled={disabled}
      value={current.upstreamId}
      onChange={event => {
        const next = alternatives.find(option => option.id === event.currentTarget.value);
        if (next) void choose(slot, next.id, next.model);
      }}
    >
      <option value={current.upstreamId} disabled={!provider?.enabled}>{currentLabel}</option>
      {alternatives.map(item => <option key={item.id} value={item.id}>{item.text}</option>)}
    </select>
  );
  return tray ? select : (
    <label className="pick-primary">
      <span className="work-label">
        <strong>{heading}</strong>
        <small>{zh ? '下次请求生效' : 'Applies on next request'}</small>
      </span>
      {select}
    </label>
  );
}
