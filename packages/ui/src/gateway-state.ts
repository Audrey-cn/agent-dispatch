import type {Takeover} from './api/client';

export function gatewayLabel(state: Takeover | null, lang: string) {
  const L = (zh: string, en: string) => lang === 'zh' ? zh : en;
  if (!state) return L('正在确认配置', 'Checking configuration');
  if (state.configInvalid) return L('配置文件损坏', 'Invalid configuration');
  if (state.status === 'missing') return L('尚未配置', 'Not configured');
  if (state.status === 'bridged') return L('Dispatch 已接管', 'Dispatch bridge configured');
  if (state.status === 'external_drift') return L('外部配置已变更', 'Configuration changed');
  if (state.gatewayEnabled) return L('第三方网关', 'External gateway');
  return L('Antigravity 官方直连', 'Antigravity direct');
}

export function gatewayHost(state: Takeover | null) {
  if (!state?.gatewayEnabled || !state.currentGatewayUrl) return '';
  try { return new URL(state.currentGatewayUrl).host; } catch { return ''; }
}
