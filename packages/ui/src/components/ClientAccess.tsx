import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy, KeyRound, Plus, ShieldCheck, Trash2 } from 'lucide-react';
import type { ClientKey, ClientVerification } from '../../../core/src/config/client-keys';
import type { DeepLinkTarget } from '../../../core/src/config/cc-switch-link';
import { discoverableSlots } from '../../../core/src/sanitizer/effort';
import type { AgentInfo, DispatchAdminClient, Routes } from '../api/client';
import { useI18n } from '../i18n';
import { QoderRestore, QoderSetup } from './QoderSetup';
import { Prompt } from './Workspace';
import './client-access.css';

export interface ClientSetup {
  mode: 'verify' | 'create';
  started: number;
  target?: DeepLinkTarget;
  qoder?: AgentInfo;
  model?: string;
  state?: 'opening' | 'sent' | 'failed';
}

interface Props {
  client: DispatchAdminClient;
  routes: Routes;
  root: string;
  setup: ClientSetup | null;
  setSetup: (next: ClientSetup | null) => void;
  manual: () => void;
}

const date = (time: string, lang: string) =>
  new Date(time).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en', { dateStyle: 'short', timeStyle: 'short' });

export function observedRequest(key: ClientKey | undefined, setup: ClientSetup) {
  if (!key?.lastSuccessAt || !(Date.parse(key.lastSuccessAt) >= setup.started)) return false;
  return !setup.model || setup.model === key.lastModel;
}

export function ClientAccess({ client, routes, root, setup, setSetup, manual }: Props) {
  const { lang } = useI18n();
  const L = (zh: string, en: string) => (lang === 'zh' ? zh : en);
  const [keys, setKeys] = useState<ClientKey[]>([]);
  const [offline, setOffline] = useState(false);
  const [revoke, setRevoke] = useState<ClientKey>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const current = ++generation.current;
    try {
      const { clients } = await client.clientKeys();
      if (current !== generation.current) return;
      setKeys(clients);
      setOffline(false);
    } catch {
      if (current === generation.current) setOffline(true);
    }
  }, [client]);
  const invalidate = useCallback(() => { generation.current++; }, []);
  const checking = !!setup;
  useEffect(() => {
    void refresh();
    const poll = window.setInterval(() => {
      if (!document.hidden) void refresh();
    }, checking ? 2500 : 12000);
    window.addEventListener('focus', refresh);
    return () => {
      invalidate();
      window.clearInterval(poll);
      window.removeEventListener('focus', refresh);
    };
  }, [refresh, checking, invalidate]);

  const confirmRevoke = async () => {
    if (!revoke || busy) return;
    setBusy(true);
    try {
      await client.revokeClientKey(revoke.id);
      setKeys(previous => previous.filter(k => k.id !== revoke.id));
      setRevoke(undefined);
      void refresh();
    } catch { setFailed(true); }
    finally { setBusy(false); }
  };
  const dialog = setup && <SetupDialog client={client} routes={routes} root={root} setup={setup} manual={manual}
    keys={keys} offline={offline} close={() => setSetup(null)} refresh={refresh}/>;
  if (setup?.qoder) return dialog;
  return (
    <div className="panel client-keys">
      <div className="client-key-heading">
        <div>
          <strong><KeyRound size={15} />{L('独立密钥', 'Client keys')}</strong>
          <p>{L('拉取模型和转发请求都需要密钥。建议每个客户端单独创建，可限制槽位或撤销。', 'Model lists and requests require a key. Give each client its own key to limit routes or revoke access.')}</p>
        </div>
        <div className="client-actions">
          <button className="secondary-button" onClick={() => setSetup({ mode: 'verify', started: Date.now() })}>
            <ShieldCheck size={14} />{L('验证接入', 'Verify access')}
          </button>
          <button data-create-key className="primary-button" onClick={() => setSetup({ mode: 'create', started: Date.now() })}>
            <Plus size={14} />{L('新建密钥', 'New key')}
          </button>
        </div>
      </div>
      {offline && <p role="alert">{L('暂时无法读取密钥状态，请检查本机网关。', 'Could not load key status. Check the local gateway.')}</p>}
      {keys.map(key => (
        <div key={key.id} className="client-key-row">
          <div>
            <strong>{key.name}<code>··{key.id.slice(-6)}</code></strong>
            <p>{key.allSlots ? L('全部槽位 · 自动更新', 'All slots · live') : key.slotIds.join(' · ')}</p>
          </div>
          <div>
            {key.firstRequestAt
              ? <span className="client-success">{L('首次成功', 'First success')} · {date(key.firstRequestAt, lang)} · {key.firstModel}</span>
              : <span>{L('等待验证', 'Awaiting verification')}</span>}
            <p>{key.lastUsedAt ? L('最近活动', 'Last activity') + ' · ' + date(key.lastUsedAt, lang) : L('尚无活动', 'No activity yet')}
              {key.lastStatus !== undefined && key.lastStatus >= 400 && <span className="client-warning"> · HTTP {key.lastStatus}</span>}
            </p>
          </div>
          <button className="text-button client-remove" onClick={() => { setFailed(false); setRevoke(key); }}
            aria-label={L('撤销 ', 'Revoke ') + key.name}>
            <Trash2 size={13} />{L('撤销', 'Revoke')}
          </button>
        </div>
      ))}
      {revoke && (
        <Prompt title={L('撤销独立密钥？', 'Revoke client key?')} close={() => setRevoke(undefined)}>
          <p>{revoke.name} ··{revoke.id.slice(-6)}<br />{L('撤销后，此密钥发起的新请求将被拒绝。其他密钥不受影响。', 'New requests using this key will be rejected. Other keys will keep working.')}</p>
          {failed && <p role="alert">{L('撤销失败，请刷新后重试。', 'Could not revoke this key. Refresh and retry.')}</p>}
          <div className="client-actions">
            <button className="secondary-button" onClick={() => setRevoke(undefined)}>{L('取消', 'Cancel')}</button>
            <button className="secondary-button client-remove" disabled={busy} onClick={confirmRevoke}>{L('确认撤销', 'Revoke key')}</button>
          </div>
        </Prompt>
      )}
      {dialog}
    </div>
  );
}

function SetupDialog({ client, routes, root, setup, keys, offline, close, manual, refresh }: Omit<Props, 'setup' | 'setSetup'> & {
  setup: ClientSetup; keys: ClientKey[]; offline: boolean; close: () => void; refresh: () => Promise<void>;
}) {
  const { lang } = useI18n();
  const L = (zh: string, en: string) => (lang === 'zh' ? zh : en);
  const { target, model, state, qoder } = setup;
  const { groups } = discoverableSlots(routes.slots);
  const initial = groups.find(g => model ? g.ids.includes(model) : g.slot.slotId === routes.defaultSlotId);
  const label = target ? (lang === 'zh' ? target.labelZh : target.labelEn) : qoder?.name ?? '';
  const address = root + (target?.endpointType === 'openai' ? '/v1' : '');
  const [mode, setMode] = useState(setup.mode);
  const [name, setName] = useState(label);
  const [allSlots, setAllSlots] = useState(true);
  const [localAllowed, setLocalAllowed] = useState(qoder?.kind !== 'cli');
  const [selected, setSelected] = useState<string[]>(initial ? [initial.slot.slotId] : []);
  const [issued, setIssued] = useState<{ key: string; client: ClientKey }>();
  const [check, setCheck] = useState<ClientVerification>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const valid = check && check.kind !== 'invalid' ? check : undefined;
  const active = valid?.kind === 'scoped' ? keys.find(k => k.id === valid.clientKeyId) : undefined;
  const inactive = !offline && valid?.kind === 'scoped' && !active;
  const available = valid?.models.filter(id => groups.some(g => g.ids.includes(id))) ?? [];
  // Before issuance, preview the selected scope. Afterwards show only the IDs
  // verified for this key, even if a route was added while the guide was open.
  const allowed = qoder && (check || issued || mode === 'verify')
    ? new Set(!offline && active ? available : [])
    : qoder && !allSlots ? new Set(groups.filter(g => selected.includes(g.slot.slotId)).flatMap(g => g.ids)) : undefined;
  const missing = !!valid && (!available.length || (!!model && !available.includes(model)));
  const verified = !offline && !missing && !!active?.lastModel && available.includes(active.lastModel) && observedRequest(active, setup);
  const failed = active?.lastRequestAt && Date.parse(active.lastRequestAt) >= setup.started && (active.lastStatus ?? 0) >= 400;
  const copy = async (id: string, value: string) => {
    setError('');
    try {
      await navigator.clipboard.writeText(value);
      setCopied(id);
      window.setTimeout(() => setCopied(old => old === id ? '' : old), 1800);
    } catch { setError(L('复制失败，请检查剪贴板权限。', 'Copy failed. Check clipboard permissions.')); }
  };
  const verify = async () => {
    if (busy || !localAllowed) return;
    setBusy(true);
    setError('');
    setCheck(undefined);
    try {
      let key = issued?.key;
      if (!key && mode === 'create') {
        const result = await (allSlots ? client.createCatalogKey(name.trim()) : client.createClientKey(name.trim(), selected));
        setIssued(result);
        key = result.key;
      }
      if (!key) key = input.current?.value.trim();
      if (input.current) input.current.value = '';
      if (!key) { setCheck({ kind: 'invalid' }); return; }
      const result = await client.verifyClientKey(key);
      await refresh();
      setCheck(result);
    } catch { setError(L('请检查本机网关、名称及槽位后重试。', 'Check the gateway, name and slots, then retry.')); }
    finally { setBusy(false); }
  };
  const switchMode = () => {
    setMode(mode === 'create' ? 'verify' : 'create');
    setCheck(undefined);
    setError('');
  };

  return (
    <Prompt title={label || L('客户端接入', 'Client setup')} close={close} dismissible={!qoder || !busy}>
      <div className="client-guide">
        {qoder && <QoderSetup agent={qoder} root={root} routes={routes} allowed={allowed} copied={copied}
          copy={copy} confirmLocal={localAllowed ? undefined : () => setLocalAllowed(true)}/>}
        {qoder && error && <p role="alert">{error}</p>}
        {target && (
          <div className="client-step">
            <strong><b>1</b>{state === 'opening' ? L('正在打开 CC Switch…', 'Opening CC Switch…')
              : state === 'sent' ? L('已请求打开 CC Switch', 'Sent to CC Switch')
              : L('未能打开 CC Switch', 'Could not open CC Switch')}</strong>
            {state === 'sent' && <p>{L('请在 CC Switch 中确认导入，保持自动启用关闭。取消导入后也可以手动接入。', 'Confirm the import in CC Switch with automatic activation off. You can also set up manually if you cancel.')}</p>}
            {state === 'failed' && <p role="alert">{L('请检查是否安装 CC Switch，或复制地址手动配置。', 'Check that CC Switch is installed or copy the address for manual setup.')}</p>}
            <div className="client-actions">
              <button className="secondary-button" onClick={() => copy('url', address)}>
                {copied === 'url' ? <Check size={13} /> : <Copy size={13} />}{address}
              </button>
              {!issued && <button className="text-button" onClick={manual}>{L('转到手动接入', 'Manual setup')}</button>}
            </div>
            {model && <code>{model}</code>}
          </div>
        )}
        {localAllowed && <>
        <div className="client-step">
          <strong><b>{target || qoder ? 2 : 1}</b>{L('验证密钥与槽位', 'Verify key and slots')}</strong>
          {!issued && mode === 'create' && <>
            <label>{L('客户端名称', 'Client name')}
              <input type="text" value={name} maxLength={60} placeholder={L('例如，工作电脑上的 Codex', 'e.g. Codex on my laptop')}
                onChange={event => setName(event.target.value)} />
            </label>
            {groups.length ? <label>{L('访问范围', 'Access')}
              <select data-key-scope value={allSlots ? 'all' : 'selected'} disabled={busy}
                onChange={event=>setAllSlots(event.target.value === 'all')}>
                <option value="all">{L('全部槽位，含今后新增的槽位', 'All slots, including future slots')}</option>
                <option value="selected">{L('仅指定槽位', 'Only selected slots')}</option>
              </select>
            </label> : <p>{L('请先在「模型编排」中新建槽位。', 'Create a slot in Model orchestration first.')}</p>}
            {!allSlots && <div className="client-slot-options">
              {groups.map(({ slot, ids }) => (
                <label key={slot.slotId}>
                  <input type="checkbox" checked={selected.includes(slot.slotId)} disabled={!!model && ids.includes(model)}
                    onChange={event => setSelected(event.target.checked ? [...selected, slot.slotId] : selected.filter(id => id !== slot.slotId))} />
                  <span>{slot.displayName}<small>{ids.join(' · ')}</small></span>
                </label>
              ))}
            </div>}
          </>}
          {!issued && mode === 'verify' && (
            <label>{L('粘贴要验证的本机接入密钥', 'Paste the local key to verify')}
              <input ref={input} type="password" autoComplete="off" spellCheck={false} onChange={() => setCheck(undefined)} />
            </label>
          )}
          {issued && !inactive && <div className="client-issued">
            <strong>{issued.client.name}{qoder && ' ··' + issued.client.id.slice(-6)}</strong>
            <p>{L('仅本次可复制。请妥善保存，关闭后无法再次读取。', 'Copy and save the key now. It cannot be retrieved after closing this dialog.')}</p>
            <button className="primary-button" onClick={() => copy('key', issued.key)}>
              {copied === 'key' ? <Check size={14} /> : <Copy size={14} />}
              {copied === 'key' ? L('已复制', 'Copied') : L('复制独立密钥', 'Copy client key')}
            </button>
          </div>}
          <div className="client-actions">
            <button className={issued ? 'secondary-button' : 'primary-button'}
              disabled={busy || (!issued && mode === 'create' && (!groups.length || (!allSlots && !selected.length) || !name.trim()))} onClick={verify}>
              {busy ? L('验证中…', 'Checking…') : issued ? L('重新验证', 'Check again') : mode === 'create'
                ? L('生成并验证', 'Create and verify') : L('验证密钥', 'Verify key')}
            </button>
            {!issued && <button className="text-button" disabled={busy} onClick={switchMode}>
              {mode === 'create' ? L('使用已有密钥', 'Use existing key') : L('新建独立密钥', 'Create a client key')}
            </button>}
          </div>
          {!qoder && error && <p role="alert">{error}</p>}
          {(inactive || check?.kind === 'invalid') && <p role="alert">{L('密钥无效或已撤销。请用本机接入密钥替换占位符。', 'Invalid or revoked key. Use a local access key to replace the placeholder.')}</p>}
          {valid && (!qoder || active) && !inactive && !offline && (
            <>
              <p className="client-success">{L('密钥有效', 'Valid key')} · {available.length} {L('个模型 ID', available.length === 1 ? 'model ID' : 'model IDs')}</p>
              {missing && <p role="alert">{L('需要的模型不存在或没有授权，请核对槽位和模型 ID。', 'Required model unavailable. Check its ID and slot permissions.')}</p>}
              {!qoder && <div className="client-model-options">
                {available.map(id => <button key={id} className="secondary-button" onClick={() => copy('id-' + id, id)}>
                  {copied === 'id-' + id ? <Check size={12} /> : <Copy size={12} />}<code>{id}</code>
                </button>)}
              </div>}
            </>
          )}
        </div>
        <div className="client-step" role="status">
          <strong className={verified ? 'client-success' : ''}><b>{target || qoder ? 3 : 2}</b>
            {verified ? L('已收到成功请求', 'Successful request received') : L('等待验证', 'Awaiting verification')}
          </strong>
          {offline ? <p role="alert">{L('暂时无法刷新请求状态。', 'Unable to refresh activity.')}</p>
            : valid?.kind === 'shared' ? <p>{L('共享密钥无法区分客户端。请为目标客户端新建独立密钥。', 'Shared keys cannot identify a client. Create a separate key for this client.')}</p>
            : verified && active?.lastSuccessAt ? <p>{active.name} · {active.lastModel} · {date(active.lastSuccessAt, lang)}</p>
            : <p>{L('在目标客户端填入独立密钥和模型 ID，保存并启用后发一条消息。仅检测这把密钥的成功推理请求。', 'Set the client key and model ID, save, enable and send a message. Only successful model calls made with this key count.')}</p>}
          {failed && <p role="alert">HTTP {active?.lastStatus} · {active?.lastStatus === 403
            ? L('请检查授权槽位和模型 ID。', 'Check slot permissions and model ID.')
            : L('请在请求记录中检查上游状态。', 'Inspect the upstream status in Requests.')}</p>}
        </div>
        </>}
        {qoder && <QoderRestore agent={qoder} manual={manual} busy={busy}/>}
      </div>
    </Prompt>
  );
}
