import { useState } from 'react';
import type { ModelCapabilityRecord, Routes, Upstream } from '../api/client';
import { lookupModelDefaults } from '../model-defaults';
import { canProbeVisionModel, nativeVisionRecord } from '../vision';
import { PROVIDER_PRESETS } from '../presets';

export type ModelHintKind = 'general' | 'vision' | 'image' | 'research' | 'fast';

const MANUAL_VALUE = '__dispatch_manual_model__';
const IMAGE_MODEL_RE = /image|flux|dall-e|imagen|ideogram|sdxl|recraft|seedream|kolors/i;

export function getKnownModelsForUpstream(
  upstreamId: string,
  upstreams: Upstream[],
  routes?: Routes,
): string[] {
  if (!upstreamId) return [];
  const u = upstreams.find(x => x.id === upstreamId);
  if (!u) return [];
  const cleanBase = u.baseUrl.replace(/\/+$/, '');
  const preset = PROVIDER_PRESETS.find(
    p => p.baseUrl && (cleanBase === p.baseUrl.replace(/\/+$/, '') || cleanBase.startsWith(p.baseUrl.replace(/\/+$/, ''))),
  );
  const routed = routes
    ? routes.slots.flatMap(s => s.targets.filter(t => t.upstreamId === upstreamId).map(t => t.model))
    : [];
  return [...new Set([
    ...(u.enabledModels ?? []),
    u.defaultModel,
    ...routed,
    ...(preset?.suggestedModels ?? []),
  ].filter((m): m is string => Boolean(m && m.trim())))];
}

export function inferDefaultModelForUpstream(
  upstreamId: string,
  upstreams: Upstream[],
  routes?: Routes,
  kind: ModelHintKind = 'general',
  capabilities: ModelCapabilityRecord[] = [],
): string {
  const known = getKnownModelsForUpstream(upstreamId, upstreams, routes);
  if (!known.length) return '';
  if (kind === 'image') {
    const imgHit = known.find(m => IMAGE_MODEL_RE.test(m));
    if (imgHit) return imgHit;
  }
  if (kind === 'vision') {
    const eligible = known.filter(m => canProbeVisionModel(m) &&
      nativeVisionRecord({ upstreamId, model: m }, capabilities)?.supportsImages !== false);
    const confirmed = eligible.find(m => nativeVisionRecord({ upstreamId, model: m }, capabilities)?.supportsImages);
    return confirmed ?? eligible.find(m => lookupModelDefaults(m).supportsImages) ?? eligible[0] ?? '';
  }
  const u = upstreams.find(x => x.id === upstreamId);
  if (u?.defaultModel && known.includes(u.defaultModel)) return u.defaultModel;
  return known[0] ?? '';
}

interface ModelSelectProps {
  upstreamId: string;
  upstreams: Upstream[];
  routes?: Routes;
  value: string;
  onChange: (model: string) => void;
  placeholder?: string;
  ariaLabel?: string;
  disabled?: boolean;
  zh?: boolean;
  allowEmptyDefault?: boolean;
  emptyDefaultLabel?: string;
}

/**
 * Principle-driven model selector:
 * - Shows a dropdown of all known/enrolled/preset models for the chosen provider first.
 * - Only reveals a text input when the user explicitly picks "Manual input" (or when no models are known).
 */
export default function ModelSelect({
  upstreamId,
  upstreams,
  routes,
  value,
  onChange,
  placeholder,
  ariaLabel,
  disabled,
  zh = true,
  allowEmptyDefault = false,
  emptyDefaultLabel,
}: ModelSelectProps) {
  const known = getKnownModelsForUpstream(upstreamId, upstreams, routes);
  const provider = upstreams.find(u => u.id === upstreamId);
  const defaultModel = provider?.defaultModel || provider?.enabledModels?.[0];
  const [forceManual, setForceManual] = useState(false);

  const valueIsKnown = value ? known.includes(value) : allowEmptyDefault;
  const isManual = forceManual || (known.length === 0) || (Boolean(value) && !valueIsKnown);

  if (!isManual) {
    return (
      <select
        aria-label={ariaLabel}
        disabled={disabled || !upstreamId}
        value={value}
        onChange={e => {
          if (e.target.value === MANUAL_VALUE) {
            setForceManual(true);
          } else {
            setForceManual(false);
            onChange(e.target.value);
          }
        }}
      >
        {allowEmptyDefault && (
          <option value="">
            {emptyDefaultLabel ?? (zh ? `跟随供应商默认（${defaultModel || '未配置'}）` : `Provider default (${defaultModel || 'not configured'})`)}
          </option>
        )}
        {known.map(m => (
          <option key={m} value={m}>{m}</option>
        ))}
        <option value={MANUAL_VALUE}>{zh ? '手动输入自定义模型 ID…' : 'Enter custom model ID…'}</option>
      </select>
    );
  }

  return (
    <div style={{ display: 'flex', gap: 6, alignItems: 'center', width: '100%' }}>
      <input
        style={{ flex: 1, minWidth: 0 }}
        aria-label={ariaLabel}
        disabled={disabled || !upstreamId}
        placeholder={placeholder ?? (zh ? '输入自定义模型 ID' : 'Enter custom model ID')}
        value={value}
        onChange={e => onChange(e.target.value)}
      />
      {known.length > 0 && (
        <button
          type="button"
          disabled={disabled}
          className="secondary-button"
          style={{ padding: '6px 9px', fontSize: 11.5, flex: 'none', whiteSpace: 'nowrap' }}
          onClick={() => {
            setForceManual(false);
            if (!value || !known.includes(value)) {
              onChange(allowEmptyDefault ? '' : (known[0] ?? ''));
            }
          }}
        >
          {zh ? '选列表' : 'List'}
        </button>
      )}
    </div>
  );
}
