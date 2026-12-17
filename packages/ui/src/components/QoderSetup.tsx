import { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { clientModelDisplayName, discoverableSlots } from '../../../core/src/sanitizer/effort';
import type { AgentInfo, Routes } from '../api/client';
import { useLang } from '../i18n';

const protocols = {
  chat: { label: 'OpenAI Compatible · Chat Completions API', base: '/v1', path: '/chat/completions' },
  responses: { label: 'OpenAI Compatible · Responses API', base: '/v1', path: '/responses' },
  messages: { label: 'Anthropic Compatible · Messages API', base: '', path: '/v1/messages' },
};
type Protocol = keyof typeof protocols;

export function QoderSetup({ agent, root, routes, allowed, copied, copy, confirmLocal }: {
  agent: AgentInfo; root: string; routes: Routes; allowed?: ReadonlySet<string>;
  copied: string; copy: (id: string, text: string) => void; confirmLocal?: () => void;
}) {
  const lang = useLang();
  const zh = lang === 'zh';
  const [protocol, setProtocol] = useState<Protocol>('chat');
  const { base, path } = protocols[protocol];
  const address = root + base;
  const rows = discoverableSlots(routes.slots).groups.flatMap(({ slot, ids }) =>
    ids.filter(id => !allowed || allowed.has(id)).map(id => ({ id, name: clientModelDisplayName(slot, id), slot })));
  function field(key: string, title: string, value: string) {
    const done = copied === key;
    return <button type="button" className="secondary-button" data-qoder-copy={key}
      aria-label={(done ? zh ? '已复制' : 'Copied' : zh ? '复制' : 'Copy') + ' ' + title + ' ' + value}
      onClick={() => copy(key, value)}>
      {done ? <Check size={13}/> : <Copy size={13}/>}<code>{value}</code>
    </button>;
  }
  return <div className="client-step" data-qoder={agent.id}>
    <strong><b>1</b>{zh ? '在 Qoder 中设置本机连接' : 'Set up a local connection in Qoder'}</strong>
    <p>{agent.hint?.[lang]}</p>
    <label>{zh ? '兼容协议' : 'Protocol'}
      <select data-qoder-protocol value={protocol} onChange={event => setProtocol(event.target.value as Protocol)}>
        {Object.entries(protocols).map(([value, item]) => <option key={value} value={value}>{item.label}</option>)}
      </select>
    </label>
    <div className="client-actions">
      Base URL {field('url-' + protocol, 'Base URL', address)}
    </div>
    <p>{zh ? '核对请求地址' : 'Check the request URL'} · <code>{address + path}</code></p>
    {!!rows.length && <div className="qoder-models">
      <div><span>Model ID · {rows.length}</span><span>{zh ? '显示名称' : 'Display name'}</span></div>
      {rows.map(({ id, name, slot }) => <div key={id} data-qoder-model={id}>
        {field('id-' + id, 'Model ID', id)}
        {field('name-' + id, zh ? '显示名称' : 'Display name', name)}
        {agent.kind === 'desktop' && <small>
          {zh ? '上下文 ' : 'Context '}{slot.maxTokens} · {zh ? '最大输出 ' : 'Max output '}{slot.maxOutputTokens}
          {slot.visionFallback ? (zh ? ' · 图片代读' : ' · Vision relay')
            : slot.supportsImages && (zh ? ' · 已声明识图' : ' · Vision declared')}
        </small>}
      </div>)}
    </div>}
    <p>{zh ? 'Dispatch 不改写 Qoder 设置。新增的模型 ID 需在客户端手动添加。校验和调用可能产生费用。'
      : 'Dispatch leaves Qoder settings unchanged. Add new IDs in the client. Validation and model requests may incur charges.'}</p>
    {confirmLocal && <button type="button" className="secondary-button" data-qoder-local onClick={confirmLocal}>
      {zh ? '向导支持本机地址和自定义模型 ID，继续' : 'The wizard accepts a local URL and custom ID. Continue'}
    </button>}
  </div>;
}

export function QoderRestore({ agent, manual, busy }: { agent: AgentInfo; manual: () => void; busy: boolean }) {
  const zh = useLang() === 'zh';
  return <div className="client-step" data-qoder-restore>
    <strong>{zh ? '如何断开' : 'Disconnect'}</strong>
    <p>{agent.kind === 'desktop'
      ? zh ? '切回原模型，在「设置 → 模型」中仅删除本次添加的模型，再到「手动接入与密钥」撤销对应的独立密钥。'
        : 'Switch back to your previous model. In Settings → Models, delete only the models you added. Revoke the corresponding key in Setup & keys.'
      : zh ? '切回原模型，在 /model → Custom 中选中本次添加的模型，按 d 删除，再到「手动接入与密钥」撤销对应的独立密钥。'
        : 'Switch back to your previous model. In /model → Custom, select the model you added and press d to delete. Revoke its key in Setup & keys.'}</p>
    <div className="client-actions">
      <button type="button" className="text-button" data-qoder-keys disabled={busy} onClick={manual}>
        {zh ? '手动接入与密钥' : 'Setup & keys'}
      </button>
    </div>
  </div>;
}
