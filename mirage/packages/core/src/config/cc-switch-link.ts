import { discoverableModels } from "../sanitizer/effort.js";
import type { AgentId } from "./agent-api.js";
import type { ModelSlot } from "../types.js";

export interface DeepLinkTarget {
  app: Exclude<AgentId,"antigravity"|"codebuddy"|"qoder"|"qoder-cn"|"copilot-vscode"|"workbuddy-global"> | "agy";
  labelZh: string;
  labelEn: string;
  endpointType: 'openai' | 'anthropic' | 'google';
  apiFormat?: 'openai_chat' | 'anthropic' | 'gemini_native';
  requiresModel?: boolean;
}

export const CC_SWITCH_TARGETS: DeepLinkTarget[] = [
  { app: 'claude', labelZh: 'Claude Code', labelEn: 'Claude Code', endpointType: 'anthropic' },
  {
    app: 'claude-desktop',
    labelZh: 'Claude Desktop',
    labelEn: 'Claude Desktop',
    endpointType: 'anthropic',
    apiFormat: 'anthropic',
  },
  {
    app: 'codex',
    labelZh: 'Codex (Desktop / CLI)',
    labelEn: 'Codex (Desktop / CLI)',
    endpointType: 'openai',
  },
  { app: 'gemini', labelZh: 'Gemini CLI', labelEn: 'Gemini CLI', endpointType: 'google' },
  { app: 'opencode', labelZh: 'OpenCode', labelEn: 'OpenCode', endpointType: 'openai' },
  {
    app: 'pi',
    labelZh: 'Pi / Pi Desktop',
    labelEn: 'Pi / Pi Desktop',
    endpointType: 'openai',
    requiresModel: true,
  },
  { app: 'grokbuild', labelZh: 'Grok Build', labelEn: 'Grok Build', endpointType: 'openai' },
  { app: 'hermes', labelZh: 'Hermes', labelEn: 'Hermes', endpointType: 'openai' },
  // Mirror the CC Switch v1 parser's accepted IDs. CodeBuddy and Qoder have
  // separate native setup flows even though they are in the app registry.
  { app: 'openclaw', labelZh: 'OpenClaw', labelEn: 'OpenClaw', endpointType: 'openai', apiFormat: 'openai_chat', requiresModel: true },
  { app: 'mcode', labelZh: 'MiniMax Code', labelEn: 'MiniMax Code', endpointType: 'openai', apiFormat: 'openai_chat', requiresModel: true },
  { app: 'kimi', labelZh: 'Kimi Code', labelEn: 'Kimi Code', endpointType: 'openai', apiFormat: 'openai_chat', requiresModel: true },
  { app: 'dsh', labelZh: 'DeepSeek Harness', labelEn: 'DeepSeek Harness', endpointType: 'openai', apiFormat: 'openai_chat', requiresModel: true },
  { app: 'omp', labelZh: 'Oh My Pi', labelEn: 'Oh My Pi', endpointType: 'openai', apiFormat: 'openai_chat', requiresModel: true },
  { app: 'copilot', labelZh: 'GitHub Copilot CLI', labelEn: 'GitHub Copilot CLI', endpointType: 'openai', apiFormat: 'openai_chat', requiresModel: true },
  { app: 'workbuddy', labelZh: 'WorkBuddy', labelEn: 'WorkBuddy', endpointType: 'openai', apiFormat: 'openai_chat', requiresModel: true },
  { app: 'zcode', labelZh: 'ZCode', labelEn: 'ZCode', endpointType: 'openai', apiFormat: 'openai_chat', requiresModel: true },
  { app: 'agy', labelZh: 'Antigravity', labelEn: 'Antigravity', endpointType: 'google', apiFormat: 'gemini_native', requiresModel: true },
];

export function ccSwitchLink(target: DeepLinkTarget, rootUrl: string, model?: string) {
  const params = new URLSearchParams({
    resource: 'provider',
    app: target.app,
    name: 'Mirage Local',
    endpoint: target.endpointType === 'openai' ? rootUrl + '/v1' : rootUrl,
    apiKey: 'replace-with-local-key',
    // Keep the imported provider inactive while it still has a placeholder key.
    enabled: 'false',
  });
  if (target.apiFormat) params.set('apiFormat', target.apiFormat);
  if (target.requiresModel) {
    if (!model) throw Error('Missing model ID');
    params.set('model', model);
  }
  return `ccswitch://v1/import?${params.toString()}`;
}

// Build the URI in the trusted main process. The renderer never supplies an
// arbitrary URL, endpoint, key, or unvalidated model to shell.openExternal.
export function ccSwitchImportUrl(app: unknown, model: unknown, port: number, slots: ModelSlot[]) {
  const target = CC_SWITCH_TARGETS.find(item => item.app === app);
  if (!target || !Number.isInteger(port) || port < 1 || port > 65535) throw Error("Invalid import");
  if (target.requiresModel) {
    if (typeof model !== "string" || model.length > 256 || /[\x00-\x1f\x7f]|mrg_|[0-9a-f]{48}/i.test(model) ||
        !discoverableModels(slots).some(m => m.modelId === model)) throw Error("Invalid import model");
  } else if (model !== undefined) throw Error("Unexpected import model");
  return ccSwitchLink(target, "http://127.0.0.1:" + port, model as string | undefined);
}
