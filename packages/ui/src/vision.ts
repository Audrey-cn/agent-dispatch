import type { ModelCapabilityRecord, ProbeResult, Routes, Target, Upstream, VisionProbeStatus } from './api/client';
import { providerReady } from './onboarding';
import { auxiliaryRoles } from './orchestration';
import { lookupModelDefaults } from './model-defaults';

const cleanModel = (model: string) => model.replace(/\[\d+[kKmM]\]$/, '').trim();
const nonChatModel = /(?:^|[^a-z0-9])(?:embeddings?|bge|rerank(?:er)?|whisper|tts|audio|transcri(?:be|ption)|realtime|dall[-_]?e|imagen|image[-_](?:gen|generation|preview)|(?:gpt|qwen)-image|gemini-.*-image|flux|midjourney|sora|veo|cogview|ideogram|sdxl|recraft|seedream|kolors|video|moderation|davinci|babbage|curie|ada)(?=$|[^a-z])/i;

export function sameVisionTarget(a: Target, b: Target): boolean {
  return a.upstreamId === b.upstreamId && cleanModel(a.model) === cleanModel(b.model);
}

export function canProbeVisionModel(model: string): boolean {
  const id = cleanModel(model).split('/').pop() ?? '';
  return !!id && !nonChatModel.test(id);
}

export function nativeVisionRecord(
  target: Target | undefined,
  capabilities: ModelCapabilityRecord[],
) {
  if (!target) return undefined;
  return capabilities.find(c => sameVisionTarget(target, c) &&
    (c.imageEvidence === 'verified' || c.imageEvidence === 'manual' || c.imageEvidence === 'rejected'));
}

export function recommendVisionRelay(
  primary: Target,
  upstreams: Upstream[],
  capabilities: ModelCapabilityRecord[],
  routes?: Routes,
): Target | undefined {
  const availableProviders = new Map(upstreams.filter(visionProviderAvailable).map(u => [u.id, u]));
  const candidates = capabilities.filter(c =>
    c.supportsImages && canProbeVisionModel(c.model) &&
    (c.imageEvidence === 'verified' || c.imageEvidence === 'manual') &&
    !sameVisionTarget(primary, c) && availableProviders.has(c.upstreamId),
  );
  const slots = routes?.slots ?? [];
  const slotTargets = slots.flatMap(slot => slot.targets);
  const relayTargets = slots.flatMap(slot => [
    ...(slot.visionFallback ? [slot.visionFallback] : []),
    ...(slot.synergy?.enabled ? auxiliaryRoles(slot).filter(role => role.kind === 'vision').map(role => role.target) : []),
  ]);
  const targetOrder = (target: Target, orderedTargets: Target[]) => {
    const index = orderedTargets.findIndex(configured => sameVisionTarget(configured, target));
    return index < 0 ? orderedTargets.length : index;
  };
  const compareId = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

  const ranked = candidates.map(candidate => {
    const provider = availableProviders.get(candidate.upstreamId);
    const model = cleanModel(candidate.model);
    const isDefault = cleanModel(provider?.defaultModel ?? '') === model;
    const isEnabled = provider?.enabledModels?.some(enabled => cleanModel(enabled) === model);
    return {
      candidate,
      crossProvider: Number(candidate.upstreamId !== primary.upstreamId),
      manual: Number(candidate.imageEvidence === 'manual'),
      slotOrder: targetOrder(candidate, slotTargets),
      relayOrder: targetOrder(candidate, relayTargets),
      providerModelOrder: isDefault ? 0 : isEnabled ? 1 : 2,
    };
  });
  ranked.sort((a, b) =>
    a.crossProvider - b.crossProvider || a.manual - b.manual ||
    a.slotOrder - b.slotOrder || a.relayOrder - b.relayOrder ||
    a.providerModelOrder - b.providerModelOrder ||
    compareId(a.candidate.upstreamId, b.candidate.upstreamId) || compareId(a.candidate.model, b.candidate.model),
  );
  const match = ranked[0]?.candidate;
  if (match) return { upstreamId: match.upstreamId, model: match.model };
}

export function suggestVisionProbe(
  primary: Target,
  upstreams: Upstream[],
  routes: Routes,
  capabilities: ModelCapabilityRecord[],
): Target | undefined {
  const configuredTargets = routes.slots.flatMap(slot => [
    ...slot.targets, ...(slot.visionFallback ? [slot.visionFallback] : []),
    ...(slot.synergy?.enabled ? auxiliaryRoles(slot).filter(r => r.kind === 'vision').map(r => r.target) : []),
  ]);
  const candidates = upstreams.filter(visionProviderAvailable).flatMap(u => {
    const models = [u.defaultModel, ...configuredTargets.filter(t => t.upstreamId === u.id).map(t => t.model),
      ...(u.enabledModels ?? [])];
    return models.flatMap(rawModel => {
      const model = rawModel?.trim();
      if (!model || !canProbeVisionModel(model)) return [];
      const target = { upstreamId: u.id, model };
      if (sameVisionTarget(primary, target) || nativeVisionRecord(target, capabilities)) return [];
      return [target];
    });
  });
  for (const sameProvider of [true, false]) {
    for (const presetVision of [true, false]) {
      const match = candidates.find(c => (c.upstreamId === primary.upstreamId) === sameProvider &&
        lookupModelDefaults(c.model).supportsImages === presetVision);
      if (match) return match;
    }
  }
}

export function visionProbeOutcome(result: ProbeResult): 'verified' | 'inconclusive' | 'failed' {
  if (!result.ok) return 'failed';
  return result.visionDirect && result.capabilities?.visionStatus === 'native_verified' ? 'verified' : 'inconclusive';
}

export function visionEvidenceLabel(
  model: string,
  profile: ModelCapabilityRecord | undefined,
  zh: boolean,
  edited?: boolean,
): string {
  if (edited !== undefined || profile?.imageEvidence === 'manual') {
    return (edited ?? profile?.supportsImages)
      ? zh ? '手动确认支持' : 'Manually confirmed'
      : zh ? '手动关闭识图' : 'Manually turned off';
  }
  if (profile?.imageEvidence === 'verified' && profile.supportsImages) {
    return zh ? '实测支持' : 'Verified';
  }
  if (profile?.imageEvidence === 'rejected') return zh ? '模型拒收图片' : 'Model rejected images';
  if (lookupModelDefaults(model).supportsImages) return zh ? '预设支持，待验证' : 'Preset support, unverified';
  return zh ? '尚未验证' : 'Unverified';
}

export function visionProviderAvailable(upstream: Upstream | undefined): boolean {
  return !!upstream && !!providerReady(upstream) && !upstream.sanitizer.downgradeImagesToText;
}

export function visionTargetIssue(
  target: Target,
  upstreams: Upstream[],
  capabilities: ModelCapabilityRecord[],
  zh: boolean,
  allowProviderDefault = false,
): string | undefined {
  const upstream = upstreams.find(u => u.id === target.upstreamId);
  if (upstream?.sanitizer.downgradeImagesToText) return zh
    ? '该供应商开启了图片占位。请选择其他供应商，或先关闭供应商的占位设置。'
    : 'This provider uses image placeholders. Choose another provider or turn off its placeholder setting.';
  if (target.upstreamId && !visionProviderAvailable(upstream)) return zh
    ? '该供应商当前不可用。' : 'This provider is unavailable.';
  const model = target.model.trim() || (allowProviderDefault ? upstream?.defaultModel : '');
  if (!target.upstreamId || !model) return zh ? '请选择供应商和视觉模型。' : 'Choose a provider and vision model.';
  const evidence = nativeVisionRecord({ ...target, model }, capabilities);
  if (evidence?.imageEvidence === 'rejected' || evidence?.supportsImages === false) return zh
    ? '当前能力档案显示该模型无法原生识图。'
    : 'The current model profile reports no native vision support.';
}

export function describeVisionProbe(status: VisionProbeStatus | undefined, zh: boolean) {
  switch (status) {
    case 'native_verified': return zh ? '已验证原生识图' : 'Native vision verified';
    case 'relayed_verified': return zh ? '已验证代读通路' : 'Vision relay verified';
    case 'inconclusive': return zh ? '尚未验证识图' : 'Vision unverified';
    case 'omitted': return zh ? '图片被省略或替换为占位符' : 'Image omitted or replaced with a placeholder';
    default: return zh ? '未测试识图' : 'Vision not tested';
  }
}

export function describeVisionIssue(result: ProbeResult, zh: boolean): string {
  switch (result.visionIssue) {
    case 'truncated': return zh ? '输出达到上限，未能完成识图测试。' : 'The output limit interrupted the vision check.';
    case 'incomplete': return zh ? '上游没有返回单个完整答案。' : 'The provider did not return one complete answer.';
    case 'empty': return zh ? '模型没有返回可核对的答案。' : 'No final answer to check.';
    case 'format': return zh ? '回答格式不符，无法核对九格图。' : 'The reply format did not match the grid test.';
    case 'scope': return zh ? '答案正确，但当前线路或凭据未能确认。' : 'Correct answer, but the current route or credentials could not be verified.';
    case 'mismatch': return zh ? '本次九格图答案不匹配，识图能力待确认。' : 'The grid answer did not match. Vision is still unconfirmed.';
    default: return '';
  }
}
