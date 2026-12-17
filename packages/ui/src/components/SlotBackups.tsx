import { ArrowDown, ArrowUp, Plus, Shield, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { parseModelEffort } from '../../../core/src/sanitizer/effort';
import type { Routes, Slot, Target, Upstream } from '../api/client';
import { useI18n } from '../i18n';
import { providerReady } from '../onboarding';
import { sameDestination } from './SlotFallbackMode';
import ModelSelect from './ModelSelect';
import './slot-backups.css';

interface SlotBackupsProps {
  slot: Slot;
  upstreams: Upstream[];
  routes: Routes;
  onChange: (targets: Target[]) => void;
  initialFocus?: boolean;
  embedded?: boolean;
  onPendingChange?: (pending: boolean) => void;
}

export function SlotBackups({
  slot, upstreams, routes, onChange, initialFocus = false, embedded, onPendingChange,
}: SlotBackupsProps) {
  const { t, lang } = useI18n();
  const zh = lang === 'zh';
  const summary = useRef<HTMLElement>(null);
  const [pending, setPending] = useState<{ target: Target; index?: number }>();
  const providers = upstreams.filter(providerReady);
  const primary = slot.targets[0];
  const backups = slot.targets.slice(1);

  useEffect(() => {
    if (!initialFocus) return;
    summary.current?.focus({ preventScroll: true });
    summary.current?.closest('details')?.scrollIntoView?.({ block: 'nearest' });
  }, [initialFocus]);

  const editingTarget = !!pending;
  useEffect(() => {
    onPendingChange?.(editingTarget);
    return () => onPendingChange?.(false);
  }, [editingTarget, onPendingChange]);

  function targetModel(target: Target) {
    const provider = upstreams.find(u => u.id === target.upstreamId);
    return parseModelEffort(target.model.trim() || provider?.defaultModel || slot.slotId).slotId;
  }

  function duplicates(target: Target, except?: number) {
    return slot.targets.some((other, index) =>
      index !== except && sameDestination(target, other, upstreams, slot.slotId));
  }

  function addBackup() {
    if (primary) setPending({ target: { upstreamId: '', model: '' } });
  }

  function replaceTarget(index: number, changes: Partial<Target>) {
    onChange(slot.targets.map((target, at) => at === index ? { ...target, ...changes } : target));
  }

  function moveBackup(index: number, offset: number) {
    const targets = [...slot.targets];
    targets.splice(index + offset, 0, ...targets.splice(index, 1));
    onChange(targets);
  }

  function providerOptions(upstreamId: string) {
    const current = upstreams.find(u => u.id === upstreamId);
    return <>
      {!providers.some(u => u.id === upstreamId) && (
        <option value={upstreamId} disabled>
          {current?.name || upstreamId || t.routing.chooseUpstream}{upstreamId && (zh ? '（不可用）' : ' (unavailable)')}
        </option>
      )}
      {providers.map(provider => <option key={provider.id} value={provider.id}>{provider.name}</option>)}
    </>;
  }

  const controls = (
      <div className="disclosure-body">
        <small className="muted">
          {zh ? '遇到可切换的上游故障时按顺序尝试备援，每次尝试都可能产生费用。图片代读由视觉分工或视觉代读设置处理。'
            : 'Dispatch tries backups in order when an upstream failure allows failover. Each attempt may incur charges. Image relay is configured separately.'}
        </small>
        {backups.length > 0 && <div className="target-list">
          {backups.map((target, index) => {
            const at = index + 1;
            const duplicate = duplicates(target, at);
            return (
              <div key={at}>
                <div className="target">
                  <span className="target-number">{at}</span>
                  <select aria-label={t.routing.targetUpstream + ' ' + at} value={target.upstreamId} disabled={!!pending}
                    onChange={e => {
                      const upstreamId = e.target.value;
                      setPending({ index: at, target: { upstreamId, model: '' } });
                    }}>
                    {providerOptions(target.upstreamId)}
                  </select>
                  <div className="slot-backup-model">
                    <ModelSelect key={target.upstreamId} ariaLabel={t.routing.targetModel + ' ' + at}
                      upstreamId={target.upstreamId} upstreams={upstreams} routes={routes} value={target.model}
                      onChange={model => replaceTarget(at, { model })} placeholder={t.routing.modelPlaceholder}
                      disabled={!!pending || !providers.some(u => u.id === target.upstreamId)} zh={zh} allowEmptyDefault
                      emptyDefaultLabel={zh
                        ? `默认模型（${targetModel({ ...target, model: '' })}）`
                        : `Default model (${targetModel({ ...target, model: '' })})`} />
                  </div>
                  <button type="button" className="bare" aria-label={t.routing.moveUp + ' ' + at}
                    disabled={!!pending || at === 1} onClick={() => moveBackup(at, -1)}><ArrowUp size={14} /></button>
                  <button type="button" className="bare" aria-label={t.routing.moveDown + ' ' + at}
                    disabled={!!pending || at === backups.length} onClick={() => moveBackup(at, 1)}><ArrowDown size={14} /></button>
                  <button type="button" className="bare danger" aria-label={t.routing.removeTarget + ' ' + at}
                    disabled={!!pending}
                    onClick={() => onChange(slot.targets.filter((_, i) => i !== at))}><Trash2 size={14} /></button>
                </div>
                {duplicate && <small className="error">
                  {zh ? '此模型已在同一供应商的主路或备援中使用。' : 'This provider and model are already used by the primary route or another backup.'}
                </small>}
              </div>
            );
          })}
        </div>}
        {pending ? (
          <div className="target">
            <select aria-label={t.routing.targetUpstream} value={pending.target.upstreamId}
              onChange={e => {
                const upstreamId = e.target.value;
                const target = { upstreamId, model: '' };
                setPending({ ...pending, target });
              }}>
              {providerOptions(pending.target.upstreamId)}
            </select>
            <div className="slot-backup-model">
              <ModelSelect key={pending.target.upstreamId} ariaLabel={t.routing.targetModel}
                upstreamId={pending.target.upstreamId} upstreams={upstreams} routes={routes} value={pending.target.model}
                onChange={model => setPending({ ...pending, target: { ...pending.target, model } })}
                zh={zh} allowEmptyDefault emptyDefaultLabel={zh ? '选择模型' : 'Choose a model'} />
            </div>
            <button type="button" className="secondary-button"
              disabled={!primary || !pending.target.model.trim() || duplicates(pending.target, pending.index) ||
                !providers.some(u => u.id === pending.target.upstreamId)}
              onClick={() => {
                const target = { ...pending.target, model: pending.target.model.trim() };
                if (pending.index === undefined) onChange([...slot.targets, target]);
                else replaceTarget(pending.index, target);
                setPending(undefined);
              }}>{pending.index === undefined ? (zh ? '添加' : 'Add') : t.modal.save}</button>
            <button type="button" className="text-button"
              onClick={() => setPending(undefined)}>{t.modal.cancel}</button>
          </div>
        ) : (
          <button type="button" className="secondary-button slot-backup-add" data-add-backup
            disabled={!primary || !providers.length} onClick={addBackup}>
            <Plus size={14} aria-hidden="true" /> {zh ? '添加备援模型' : 'Add backup model'}
          </button>
        )}
        {pending?.target.model.trim() && duplicates(pending.target, pending.index) && <small className="error" role="status">
          {zh ? '该模型已用于主路或其他备援，请改选。' : 'Already used as the primary or another backup. Choose another model.'}
        </small>}
        {(!primary || !providers.length) && <small className="muted">
          {primary
            ? (zh ? '请先准备一个可用的供应商。' : 'Set up an available provider first.')
            : (zh ? '请先选择主模型。' : 'Choose a primary model first.')}
        </small>}
      </div>
  );
  if (embedded) return <div className="slot-backups" data-slot-backups>{controls}</div>;
  return (
    <details className="disclosure slot-backups" data-slot-backups open={initialFocus}>
      <summary ref={summary} data-initial-focus={initialFocus || undefined}>
        <Shield size={15} aria-hidden="true" />
        {t.routing.failoverTitle}
        <small>{pending ? (zh ? '待确认' : 'Pending') : backups.length || (zh ? '未设置' : 'Not set')}</small>
      </summary>
      {controls}
    </details>
  );
}
