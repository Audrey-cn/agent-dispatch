import { parseModelEffort } from '../../../core/src/sanitizer/effort';
import type { MaskedCapabilitySidecarsConfig } from '../../../core/src/capabilities/sidecars-store';
import type { CapabilitySidecarsState, Slot, Upstream } from '../api/client';
import { isGroup } from '../orchestration';
import './effective-signal-flow.css';

type Provider = Pick<Upstream, 'name' | 'enabled'>;
export interface SynergySignalMember {
  id: string;
  roleLabel: string;
  model: string;
  providerName?: string;
  triggerHint: string;
  enabled: boolean;
}

type Props = {
  slot: Slot;
  zh: boolean;
  isDefault?: boolean;
  primary?: Provider;
  resolvedModel: string;
  nativeVision?: boolean;
  readerProviderName?: string;
  readerModel?: string;
  synergyMembers?: SynergySignalMember[];
  firstBackupProvider?: Provider;
  inheritedFailureProvider?: Provider;
  sidecars?: MaskedCapabilitySidecarsConfig | CapabilitySidecarsState | null;
  activeFlow?: boolean;
  onEditPrimary: () => void;
  onEditSynergy?: () => void;
  onEditVision: () => void;
  onEditStandby: () => void;
};

function formatCompactTokens(value: number) {
  if (value >= 1_000_000) {
    return (value % 1_048_576 === 0 ? value / 1_048_576 : Number((value / 1_000_000).toFixed(1))) + 'M';
  }
  if (value >= 1000) {
    return (value % 1024 === 0 ? value / 1024 : Math.round(value / 1000)) + 'K';
  }
  return String(value);
}

function Wire({ path, state, branch }: {
  path: string;
  state: 'off' | 'active' | 'standby';
  branch: 'primary' | 'synergy' | 'vision' | 'standby';
}) {
  return <g data-wire={state} data-branch={branch}>
    <path d={path} />
    {state === 'active' && <path className="signal-pulse" d={path} />}
  </g>;
}

export function EffectiveSignalFlow({
  slot, zh, isDefault, primary, resolvedModel, nativeVision = slot.supportsImages && primary?.enabled,
  readerProviderName, readerModel, synergyMembers = [], firstBackupProvider, inheritedFailureProvider,
  sidecars, activeFlow, onEditPrimary, onEditSynergy, onEditVision, onEditStandby,
}: Props) {
  const label = (cn: string, en: string) => zh ? cn : en;
  const group = isGroup(slot);
  const image = sidecars?.effective.image;
  const imageGenReady = !!(image?.ready && image.mode !== 'off');
  const reader = readerProviderName || '';
  const relay = !!reader || !!slot.visionFallback;
  const vision = nativeVision ? label('识图原生直通', 'Native vision')
    : reader ? (readerModel ? `${reader} · ${readerModel}` : reader + label(' 独立识图', ' vision'))
    : relay ? label('自动识图待命', 'Vision standby') : label('纯文本模式', 'Text only');
  const search = sidecars?.effective.search;
  const dedicated = search?.mode !== 'off' && !!search?.activeTier && search.activeTier !== 'native-auto';
  const searchText = search?.mode === 'off' ? label('联网已关', 'Search off')
    : dedicated ? label('独立联网分流', 'Dedicated search') : label('联网跟随主路', 'Search follows primary');
  const visionPrefix = !nativeVision && reader && readerModel ? label('独立识图 · ', 'Vision relay · ') : '';
  const policy = visionPrefix + (imageGenReady ? searchText + ' · ' + label('生图就绪', 'Image gen') : searchText);
  const visionWire = nativeVision || (dedicated && !['off', 'unconfigured'].includes(search.activeTier))
    ? 'active' : relay ? 'standby' : 'off';

  const count = Math.max(0, slot.targets.length - 1);
  const backups = label('槽位备援 ×' + count, count + ' slot backup(s)');
  const inherited = !group && slot.inheritFailure !== false && inheritedFailureProvider;
  const leadSynergy = group ? synergyMembers[0] : undefined;
  const extraSynergyCount = Math.max(0, synergyMembers.length - 1);
  const showStandbyInGroup = !leadSynergy || count > 0;

  let standbyTitle = label('备援接力', 'Standby');
  let standby = label('仅主路直连', 'Primary only');
  let detail = slot.inheritFailure === false ? label('已关闭继承', 'Fallback off') : label('未设兜底', 'No standby');
  if (group) {
    if (count) {
      standby = firstBackupProvider?.name || backups;
      detail = count > 1 ? label('共 ' + count + ' 级组内备援', count + ' group backups')
        : label('429/503 自动接力', 'Auto switch on 429/503');
    } else {
      standbyTitle = label('协同分工', 'Auxiliary role');
      standby = label('待添加协同模型', 'No auxiliary role');
      detail = label('点击配置执行或专项副手', 'Click to add an auxiliary model');
    }
  } else if (count) {
    standby = firstBackupProvider?.name || backups;
    detail = count > 1 ? label('共 ' + count + ' 级接力', count + ' backups')
      : label('429/503 自动接力', 'Auto switch on 429/503');
  } else if (inherited) {
    standby = inherited.name;
    detail = label('继承全局兜底', 'Global fallback');
  }

  const threeBranches = Boolean(leadSynergy && showStandbyInGroup);
  const synergySummaryTitle = synergyMembers
    .map(m => `${m.roleLabel}: ${[m.providerName, m.model].filter(Boolean).join(' · ')}`)
    .join('\n');

  const node = (title: string, value: string, sub: string, fullTitle?: string) => <>
    <small>{title}</small>
    <strong title={fullTitle || value}>{value}</strong>
    <small title={fullTitle || sub}>{sub}</small>
  </>;
  return <section className="signal-flow-card" data-active={!!activeFlow} data-branches={threeBranches ? 3 : 2}>
    <h4>{label('生效信号流', 'Effective signal flow')}</h4>
    <div className="signal-flow-grid">
      <div data-signal-node="inbound">
        {node(label('入站槽位', 'Inbound'), isDefault ? label('默认槽位', 'Default slot') : slot.slotId,
          formatCompactTokens(slot.maxTokens) + ' / ' + formatCompactTokens(slot.maxOutputTokens))}
      </div>
      <svg viewBox="0 0 24 100" preserveAspectRatio="none" aria-hidden="true">
        <Wire branch="primary" state={primary?.enabled ? 'active' : 'off'} path="M 0 50 H 24" />
      </svg>
      <button type="button" data-signal-node="primary" onClick={onEditPrimary}>
        {node(group ? label('主脑模型', 'Primary lead') : label('主路执行', 'Primary'),
          primary?.name || label('待绑定供应商', 'Unbound'),
          [resolvedModel, parseModelEffort(slot.targets[0]?.model || slot.slotId).effort ?? slot.defaultEffort].filter(Boolean).join(' · '))}
      </button>
      <svg viewBox="0 0 28 100" preserveAspectRatio="none" aria-hidden="true">
        {leadSynergy && threeBranches ? <>
          <Wire branch="synergy" state={leadSynergy.enabled ? 'active' : 'off'} path="M 0 50 C 14 50, 14 17, 28 17" />
          <Wire branch="vision" state={visionWire} path="M 0 50 H 28" />
          <Wire branch="standby" state={count ? 'standby' : 'off'} path="M 0 50 C 14 50, 14 83, 28 83" />
        </> : leadSynergy ? <>
          <Wire branch="synergy" state={leadSynergy.enabled ? 'active' : 'off'} path="M 0 50 C 14 50, 14 24, 28 24" />
          <Wire branch="vision" state={visionWire} path="M 0 50 C 14 50, 14 76, 28 76" />
        </> : <>
          <Wire branch="vision" state={visionWire} path="M 0 50 C 14 50, 14 24, 28 24" />
          <Wire branch="standby" state={count || inherited ? 'standby' : 'off'} path="M 0 50 C 14 50, 14 76, 28 76" />
        </>}
        <path className="signal-junction" d="M 2 50 H 2.01" />
      </svg>
      {leadSynergy && (
        <button type="button" data-signal-node="synergy" onClick={onEditSynergy ?? onEditPrimary}>
          {node(
            extraSynergyCount ? `${leadSynergy.roleLabel} +${extraSynergyCount}` : leadSynergy.roleLabel,
            leadSynergy.model,
            [leadSynergy.providerName, leadSynergy.triggerHint].filter(Boolean).join(' · '),
            synergySummaryTitle,
          )}
        </button>
      )}
      <button type="button" data-signal-node="sidecars" onClick={onEditVision}>
        {node(label('识图与联网', 'Vision & web'), vision, policy)}
      </button>
      {(!group || showStandbyInGroup) && (
        <button type="button" data-signal-node="standby" onClick={count || !group ? onEditStandby : (onEditSynergy ?? onEditPrimary)}>
          {node(standbyTitle, standby, detail)}
        </button>
      )}
    </div>
  </section>;
}
