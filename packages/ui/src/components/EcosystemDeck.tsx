import { useState } from 'react';
import {
  Box,
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  Layers,
  LayoutGrid,
  Terminal,
} from 'lucide-react';
import { clientModelIds, discoverableSlots } from '../../../core/src/sanitizer/effort';
import { Prompt } from './Workspace';
import { isGroup } from '../orchestration';
import type { AgentAPI, DispatchAdminClient, Routes } from '../api/client';
import { AgentAccess, type AgentBridge } from './AgentAccess';
import { groupClientFamilies } from './AgentList';
import { AgentLogo } from './AgentPoster';
import { ClientAccess, type ClientSetup } from './ClientAccess';
import { CC_SWITCH_TARGETS, type DeepLinkTarget } from '../../../core/src/config/cc-switch-link';
import { useI18n } from '../i18n.js';

export { clientModelIds };

export interface EcosystemDeckProps {
  configure?: () => void;
  onConnected?: (active: boolean) => void;
  openRoutes?: () => void;
  hasProviders?: boolean;
  agents?: AgentAPI;
  bridge?: AgentBridge;
  manual?: boolean;
  openManual?: () => void;
  client?: DispatchAdminClient;
  importing: boolean;
  setImporting: (enabled: boolean) => void;
  getKey: () => Promise<{ key: string }>;
  status: { host: string; port: number } | null;
  routes: Routes;
  ccSwitchDetected?: boolean;
}

export { CC_SWITCH_TARGETS, ccSwitchLink } from '../../../core/src/config/cc-switch-link';

const targetAgent = (target: DeepLinkTarget) => target.app === 'agy' ? 'antigravity' : target.app;
const importTargets = groupClientFamilies(CC_SWITCH_TARGETS, targetAgent);

function ClientModels({
  routes,
  models,
  copied,
  copy,
}: {
  routes: Routes;
  models: ReturnType<typeof discoverableSlots<Routes['slots'][number]>>;
  copied: string;
  copy: (id: string, text: string) => void;
}) {
  const { lang } = useI18n();
  const zh = lang === 'zh';
  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = useState(false);
  const term = query.trim().toLowerCase();
  const { conflicts, groups } = models;
  const count = groups.reduce((n, group) => n + group.ids.length, 0);
  const visible = !term
    ? groups
    : groups
        .map(({ slot, ids }) => ({
          slot,
          ids: slot.displayName.toLowerCase().includes(term)
            ? ids
            : ids.filter((id) => id.toLowerCase().includes(term)),
        }))
        .filter((group) => group.ids.length);

  return (
    <section className="eco-models" aria-labelledby="eco-model-title">
      <div className="eco-model-heading">
        <h3 id="eco-model-title">
          {zh ? '可用模型' : 'Available models'}{' '}
          <span className="tabular-nums">
            {routes.slots.length} {zh ? '个槽位' : 'slots'} · {count} ID
          </span>
        </h3>
        {!collapsed && count > 0 && (count > 5 || query) && (
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={zh ? '搜索名称或 ID' : 'Search name or ID'}
            aria-label={zh ? '搜索名称或 ID' : 'Search name or ID'}
          />
        )}
        {count > 0 && (
          <button
            type="button"
            className="text-button"
            aria-expanded={!collapsed}
            aria-controls="eco-model-ids"
            onClick={() => setCollapsed(!collapsed)}
          >
            {collapsed ? (zh ? '展开' : 'Show') : zh ? '收起' : 'Hide'} <ChevronDown size={14} />
          </button>
        )}
      </div>
      {conflicts.length > 0 && (
        <p role="alert" className="error">
          {zh
            ? '以下槽位使用了保留的档位后缀，请在模型编排中重命名'
            : 'Rename slots with reserved effort suffixes in Model orchestration'}{' '}
          · {conflicts.map((s) => s.slotId).join(', ')}
        </p>
      )}
      <div id="eco-model-ids" hidden={collapsed && count > 0}>
        {!count && !conflicts.length ? (
          <p>
            {zh
              ? '在「模型编排」中新建槽位后，模型 ID 会显示在这里。'
              : 'Create a slot in Model orchestration to see its model ID here.'}
          </p>
        ) : (
          <>
            <p>
              {zh
                ? '客户端可通过 /v1/models 自动获取模型 ID。'
                : 'Clients can discover model IDs at /v1/models.'}
            </p>
            {visible.length === 0 ? (
              <p role="status">{zh ? '没有匹配的模型' : 'No matching models'}</p>
            ) : (
              <div className="eco-param-table">
                {visible.map(({ slot, ids }) => {
                  const Icon = isGroup(slot) ? Layers : Box;
                  const same = ids.length === 1 && ids[0] === slot.displayName;
                  return (
                    <div className={'eco-model-row' + (same ? ' same-id' : '')} key={slot.slotId}>
                      <div className="eco-model-name">
                        <Icon
                          size={15}
                          aria-label={
                            isGroup(slot)
                              ? zh
                                ? '协同编排'
                                : 'Orchestration'
                              : zh
                                ? '模型槽位'
                                : 'Model slot'
                          }
                        />
                        {same ? <code>{slot.displayName}</code> : <strong>{slot.displayName}</strong>}
                        {routes.defaultSlotId === slot.slotId && <small>{zh ? '默认' : 'Default'}</small>}
                      </div>
                      <div className="eco-model-values">
                        {ids.map((id) => (
                          <div key={id} className="eco-model-value" data-model-id={id}>
                            {!same && <code>{id}</code>}
                            <button
                              type="button"
                              className="text-button"
                              onClick={() => copy('slot-' + id, id)}
                              aria-label={(zh ? '复制模型 ID ' : 'Copy model ID ') + id}
                            >
                              {copied === 'slot-' + id ? <Check size={14} /> : <Copy size={14} />}
                              {copied === 'slot-' + id ? (zh ? '已复制' : 'Copied') : zh ? '复制' : 'Copy'}
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}

export default function EcosystemDeck({
  getKey, status, routes, ccSwitchDetected, importing, setImporting, client, agents, bridge, manual, openManual, configure, onConnected, openRoutes, hasProviders,
}: EcosystemDeckProps) {
  const { lang } = useI18n();
  const L = (zh: string, en: string) => (lang === 'zh' ? zh : en);
  const [copied, setCopied] = useState('');

  const host = status?.host ?? '127.0.0.1';
  const port = status?.port ?? 18765;
  const openaiUrl = `http://${host}:${port}/v1`;
  const rootUrl = `http://${host}:${port}`;
  const [setup, setSetup] = useState<ClientSetup | null>(null);
  const [importTarget, setImportTarget] = useState<DeepLinkTarget | null>(null);

  const copyText = async (id: string, text: string) => {
    try {
      if (id === 'key' || id === 'env') text = text.replaceAll('<LOCAL_KEY>', (await getKey()).key);
      await navigator.clipboard.writeText(text);
    } catch {
      setCopied('error');
      return;
    }
    setCopied(id);
    setTimeout(() => setCopied((c) => (c === id ? '' : c)), 1800);
  };

  const models = discoverableSlots(routes.slots);
  const sendImport = async (target: DeepLinkTarget, model?: string) => {
    const attempt: ClientSetup = { mode: 'create', started: Date.now(), target, model, state: 'opening' };
    setSetup(attempt);
    await copyText('key', '<LOCAL_KEY>');
    let sent = false;
    try {
      sent = await window.dispatchDesktop?.openCcSwitch?.(target.app, model) ?? false;
    } catch { /* Offer manual setup for unavailable protocol handlers. */ }
    setSetup(current => current === attempt ? { ...attempt, state: sent ? 'sent' : 'failed' } : current);
  };
  const launchDeepLink = (target: DeepLinkTarget) => {
    if (target.requiresModel) {
      const ids = models.groups.flatMap((group) => group.ids);
      if (ids.length !== 1) {
        setImportTarget(target);
        return;
      }
      void sendImport(target, ids[0]);
      return;
    }
    void sendImport(target);
  };

  const envSnippet = `# Anthropic (Claude Code)\nexport ANTHROPIC_BASE_URL="${rootUrl}"\nexport ANTHROPIC_AUTH_TOKEN="<LOCAL_KEY>"\n\n# OpenAI Compatible\nexport OPENAI_BASE_URL="${openaiUrl}"\nexport OPENAI_API_KEY="<LOCAL_KEY>"`;

  const paramRows: Array<{ id: string; label: string; hint?: string; value: string }> = [
    {
      id: 'oai',
      label: L('OpenAI / Responses 入口', 'OpenAI / Responses'),
      hint: L(
        'Base URL 含 /v1。客户端会自动添加 /v1 时，请改用下方根地址。',
        'Includes /v1. If your client adds /v1, use the root URL below.',
      ),
      value: openaiUrl,
    },
    {
      id: 'root',
      label: L('Anthropic / Google 原生入口', 'Anthropic / Google Native'),
      hint: L(
        '根地址，适用于自带版本路径的 Claude Code 和 Gemini CLI',
        'Root URL for Claude Code and Gemini CLI, which add their own version paths.',
      ),
      value: rootUrl,
    },
    {
      id: 'key',
      label: L('共享接入密钥', 'Shared access key'),
      hint: L(
        '兼容旧客户端，可用全部槽位。新客户端建议使用独立密钥。',
        'Legacy access to every slot. Use a client key for new connections.',
      ),
      value: '<LOCAL_KEY>',
    },
  ];

  const showManual = () => { setSetup(null); if (openManual) openManual(); else setImporting(false); };
  if (agents && !importing && !manual) return (
    <>
      <AgentAccess client={client} onConnected={onConnected} openRoutes={openRoutes} configure={configure} hasProviders={hasProviders}
        api={agents} routes={routes} bridge={bridge} manual={showManual} ccSwitch={() => setImporting(true)}
        setupQoder={client && status ? qoder => setSetup({ mode: 'create', started: Date.now(), qoder }) : undefined}/>
      {client && setup?.qoder && <ClientAccess client={client} routes={routes} root={rootUrl} setup={setup}
        setSetup={setSetup} manual={showManual}/>}
    </>
  );
  return (
    <div className="eco-page">
      <div className="client-switch">
        <div className="route-tabs" role="group" aria-label={L('接入方式', 'Connection method')}>
          {agents && <button data-agent="overview" aria-pressed={false}
            onClick={() => { setSetup(null); setImporting(false); }}>
            <LayoutGrid size={15} />{L('接管总览', 'Overview')}
          </button>}
          <button data-agent="manual" aria-pressed={!importing} onClick={showManual}>
            <Terminal size={15} />
            {agents ? L('手动接入与密钥', 'Setup & keys') : L('手动接入', 'Manual setup')}
          </button>
          <button data-agent="cc-switch" aria-pressed={importing} onClick={() => setImporting(true)}>
            <Layers size={15} />
            CC Switch <span>{CC_SWITCH_TARGETS.length}</span>
          </button>
        </div>
        <p className="eco-intro">
          {L(
            '本机网关可以独立使用，无需接管 Antigravity。',
            'Use the local gateway without taking over Antigravity.',
          )}
        </p>
      </div>
      {!agents && bridge && !bridge.state.configInvalid && <div className="panel row-card">
        <strong>Antigravity</strong>
        <button type="button" className="secondary-button" disabled={bridge.busy} aria-haspopup="dialog"
          onClick={bridge.toggle}>{bridge.state.status === 'external_drift' ? L('核对变更','Review changes') :
            bridge.state.status === 'bridged' ? L('关闭接管','Stop managing') : L('接管','Take over')}</button>
      </div>}
      {client && <ClientAccess client={client} routes={routes} root={rootUrl} setup={setup} setSetup={setSetup}
        manual={showManual} />}
      {copied === 'error' && (
        <div role="alert">{L('复制失败，请检查剪贴板权限', 'Copy failed. Check clipboard permissions.')}</div>
      )}
      <div className="panel client-manual" hidden={importing}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 8,
          }}
        >
          <strong style={{ fontSize: 13.5 }}>{L('地址与密钥', 'Endpoints and key')}</strong>
          <span className="mini-tag green">{L('仅限本机', 'Loopback only')}</span>
        </div>

        <div className="eco-param-table">
          {paramRows.map((row) => (
            <div className="eco-param-row" key={row.id}>
              <div className="eco-param-label">
                <strong>{row.label}</strong>
                {row.hint && <small className="muted">{row.hint}</small>}
              </div>
              <code className="eco-param-value">{row.id === 'key' ? '••••••••' : row.value}</code>
              <button
                type="button"
                className="secondary-button eco-param-copy"
                onClick={() => copyText(row.id, row.value)}
              >
                {copied === row.id ? <Check size={13} /> : <Copy size={13} />}
                <span>{copied === row.id ? L('已复制', 'Copied') : L('复制', 'Copy')}</span>
              </button>
            </div>
          ))}
        </div>
        <ClientModels routes={routes} models={models} copied={copied} copy={copyText} />
        <details className="disclosure" style={{ marginTop: 2 }}>
          <summary>{L('终端环境变量', 'CLI environment variables')}</summary>
          <div className="disclosure-body">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <small className="muted">
                {L(
                  '复制时会填入共享密钥，请勿分享剪贴板内容。',
                  'Copying includes your shared key. Keep the clipboard contents private.',
                )}
              </small>
              <button
                type="button"
                className="secondary-button"
                style={{ padding: '4px 10px', fontSize: 11.5 }}
                onClick={() => copyText('env', envSnippet)}
              >
                {copied === 'env' ? <Check size={12} /> : <Copy size={12} />}{' '}
                {copied === 'env' ? L('已复制', 'Copied') : L('复制全部', 'Copy all')}
              </button>
            </div>
            <pre className="eco-snippet" style={{ paddingRight: 12 }}>
              {envSnippet}
            </pre>
          </div>
        </details>
      </div>

      {importTarget && (
        <Prompt title={L('为 ' + importTarget.labelZh + ' 选择模型', 'Choose a model for ' + importTarget.labelEn)} close={() => setImportTarget(null)}>
          {!models.groups.length ? (
            <p>
              {L(
                '需要模型 ID，请先在「模型编排」中新建槽位。',
                'A model ID is required. Create a slot in Model orchestration first.',
              )}
            </p>
          ) : (
            <div className="eco-pi-models">
              {models.groups.flatMap(({ slot, ids }) =>
                ids.map((id) => (
                  <button
                    type="button"
                    key={id}
                    className="secondary-button"
                    onClick={() => {
                      void sendImport(importTarget, id);
                      setImportTarget(null);
                    }}
                  >
                    <span>
                      {slot.displayName !== id && <strong>{slot.displayName}</strong>}
                      <code>{id}</code>
                    </span>
                    <ExternalLink size={14} />
                  </button>
                )),
              )}
            </div>
          )}
        </Prompt>
      )}

      <div className="panel client-import" hidden={!importing}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <Layers size={15} style={{ color: 'var(--accent)' }} />
          <strong style={{ fontSize: 13.5 }}>{L('导入到 CC Switch', 'Import to CC Switch')}</strong>
          {ccSwitchDetected && (
            <span className="mini-tag">{L('已找到 CC Switch 状态文件', 'CC Switch state file found')}</span>
          )}
        </div>

        <p style={{ margin: 0, fontSize: 12 }}>
          {L(
            '确认「导入后立即切换」或「添加到应用配置」已关闭。导入后编辑 Dispatch Local，用独立密钥替换占位符，保存后再启用。链接不含真实密钥。',
            'Keep “Switch after import” or “Add to app config” off. After import, edit Dispatch Local and replace the placeholder with a dedicated client key. Save before enabling. The link contains no real key.',
          )}
        </p>

        <p role="status">{copied === 'key'
          ? L('密钥已复制，可在 CC Switch 中粘贴。', 'Key copied. Paste it in CC Switch.')
          : L('选择客户端，复制密钥并在 CC Switch 中打开。', 'Choose a client to copy the key and open CC Switch.')}</p>
        <div className="eco-deeplink-grid">
          {importTargets.map((target) => {
            return (
              <button
                key={target.app}
                type="button"
                className="secondary-button eco-deeplink-btn"
                onClick={() => launchDeepLink(target)}
              >
                <span aria-hidden="true" className="client-initial">
                  <AgentLogo id={targetAgent(target)}/>
                </span>
                <span>{lang === 'zh' ? target.labelZh : target.labelEn}</span>
                <ExternalLink size={12} style={{ marginLeft: 'auto', opacity: 0.55 }} />
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
