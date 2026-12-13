import { useEffect, useState } from 'react';
import { ArrowRight, Plus, RefreshCw, ShieldCheck } from 'lucide-react';
import type { DispatchAPI } from '../api/client';
import { useLang } from '../i18n';

type Setup = Awaited<ReturnType<NonNullable<DispatchAPI['connectionSetup']>>>;
type Grant = Parameters<NonNullable<DispatchAPI['createPersonal']>>[0];
type Routes = Awaited<ReturnType<DispatchAPI['status']>>['routes'];
type Host = 'claude' | 'codex';
type Status = Awaited<ReturnType<NonNullable<DispatchAPI['registration']>>>;

export function DispatchPersonal({api, ready, addModel}: {
  api: DispatchAPI; ready: (setup:Setup) => void; addModel: () => void;
}) {
  const zh = useLang() === 'zh';
  const t = (cn: string, en: string) => zh ? cn : en;
  const [routes, list] = useState<Routes>();
  const [revision, reload] = useState(0);
  const [routeId, select] = useState('');
  const [capabilities, allow] = useState<Grant['capabilities']>(['summarize']);
  const [limit, update] = useState('5');
  const [busy, setBusy] = useState(false);
  const [failure, fail] = useState<'read' | 'write'>();
  useEffect(() => {
    let active = true;
    list(undefined);
    fail(undefined);
    void api.status().then(status => {
      if (!active) return;
      if (!status.available) throw Error();
      const options = status.routes.filter(x => /^[~]?[a-zA-Z0-9][a-zA-Z0-9._:/+@\[\]-]{0,255}$/.test(x.model) &&
        !x.model.includes(':/') && !x.model.split('/').some(part => !part || part === '.' || part === '..'));
      list(options);
      const valid = options.filter(x => !x.blocked);
      select(valid.length === 1 ? valid[0]!.id : '');
    }).catch(() => { if (active) fail('read'); });
    return () => { active = false; };
  }, [api, revision]);
  const choices = {summarize:t('摘要','Summary'), review:t('审阅','Review'), extract:t('提取','Extraction')};
  const available = routes?.some(x => !x.blocked);
  const selected = routes?.find(x => x.id === routeId);
  const valid = selected && !selected.blocked && capabilities.length > 0 && /^[1-9]\d{0,2}$|^1000$/.test(limit);
  const save = async () => {
    if (!valid || busy) return;
    setBusy(true);
    fail(undefined);
    try {
      const setup = await api.createPersonal!({routeId, capabilities, limit:Number(limit)});
      if (setup) ready(setup);
    } catch { fail('write'); }
    finally { setBusy(false); }
  };
  return <div className="dp-personal" data-personal="setup">
    {!routes && !failure && <p role="status">{t('正在查找可用模型…','Finding models…')}</p>}
    {routes && !available && <p role="status">{routes.length
      ? t('现有模型暂不可用，请检查额度或供应商状态。','Check your providers and spending limits.')
      : t('先添加一个单模型槽位。使用单个密钥，派工时只调用选定的模型。','Add a single-model slot with one key. Dispatch uses only that model.')}</p>}
    {available && <>
      <label>{t('使用已有模型','Use an existing model')}
        <select data-personal="model" value={routeId} disabled={busy} onChange={event => select(event.target.value)}>
          <option disabled value="">{t('选择模型和供应商','Choose a model and provider')}</option>
          {routes!.map(x => <option key={x.id} value={x.id} disabled={!!x.blocked}>
            {x.displayName || x.slot} · {x.provider}{x.blocked ? t('（不可用）',' (unavailable)') : ''}
          </option>)}
        </select>
      </label>
      {selected && <p>{t('模型 ID','Model ID')} · {selected.model}</p>}
    </>}
    {routes && <button type="button" disabled={busy} data-personal="add-model"
      className={available ? 'text-button' : 'primary-button'} onClick={addModel}>
      <Plus size={15}/>{available ? t('添加其他模型','Add another model') : t('添加供应商或模型', 'Add a provider or model')}</button>}
    {available && <>
      <fieldset disabled={busy}><legend>{t('允许哪些任务','Allowed tasks')}</legend>
        {(Object.keys(choices) as (keyof typeof choices)[]).map(key => <label key={key}>
          <input type="checkbox" data-personal={key} checked={capabilities.includes(key)}
            onChange={e => allow(e.target.checked ? [...capabilities, key] : capabilities.filter(x => x !== key))}/>
          {choices[key]}</label>)}
      </fieldset>
      <label className="dp-limit">{t('累计调用上限（含重试）','Total attempts including retries')}
        <input data-personal="limit" type="number" min="1" max="1000" step="1" required value={limit}
          disabled={busy} onChange={event => update(event.target.value)}/></label>
      <p>{t('派工时，任务内容会通过本机网关发送给所选供应商。网关需在线，额度用完即停止。','The local gateway must be online. Task content goes to this provider. Dispatch stops at the limit.')}</p>
      <button type="button" className="primary-button" data-personal="create" disabled={!valid || busy} onClick={() => void save()}>
        {busy ? t('正在创建…','Creating…') : t('创建并选择 Agent','Create and choose agent')}<ArrowRight size={15}/></button>
    </>}
    {failure && <p role="alert">{failure === 'read' ? t('调度服务暂不可用。','Dispatch unavailable.') :
      t('未能创建。请核对模型和已有个人项目，原有授权不会被覆盖。','Could not create project. Check the model and existing grants. No grants were overwritten.')}</p>}
    {(failure || routes && !available) && <button type="button" className="text-button" onClick={() => reload(n => n+1)}>
      <RefreshCw size={14}/>{t('重新检查','Check again')}</button>}
  </div>;
}

export function AgentRegistration({host, name, pin, register, verify, busy, manual}: {
  host: Host; name: string; pin?: string; register: NonNullable<DispatchAPI['registration']>;
  verify: () => void; busy: boolean; manual: React.ReactNode;
}) {
  const zh = useLang() === 'zh';
  const t = (cn: string, en: string) => zh ? cn : en;
  const [state, set] = useState<Status>();
  const [pending, wait] = useState(false);
  const [removed, mark] = useState(false);
  useEffect(() => {
    let active = true;
    void register(host,'status',pin).then(value => { if (active) set(value); },
      () => { if (active) set('failed'); });
    return () => { active = false; };
  }, [register,host,pin]);
  async function apply(action: 'add'|'remove'|'status') {
    wait(true);
    try {
      const result = await register(host,action,pin);
      if (result !== 'canceled') { set(result); mark(action === 'remove' && result === 'absent'); }
    } catch { set('failed'); }
    finally { wait(false); }
  }
  const connected = state === 'connected';
  const message = !state || pending ? t('正在核对配置…','Checking settings…') :
    connected ? t('工具已添加。复制下方指令，粘贴到 ' + name + ' 的新对话并发送。收到回执后，这里会显示「已验证」。若找不到工具，请重启 ' + name + '。','Tools added. Copy the check below and send it in a new ' + name + ' chat. A successful reply shows Verified here. Restart ' + name + ' if the tools are missing.') :
    state === 'absent' ? removed ? t('已移除工具，项目和任务记录已保留。','Tools removed. Project and tasks preserved.') :
      t('只为当前用户添加派工工具，不改变聊天模型。','Add Dispatch tools for this user and keep other settings.') :
    state === 'missing' ? t('未找到客户端命令。请先安装客户端，或选择其他接入方式。','Client command not found. Install it or choose another connection method.') :
    state === 'conflict' ? t('同名工具配置不同，已保留原设置。请在客户端核对。','A different entry uses this name. Review it in the client. Changes were skipped.') :
      t('无法核对配置。请检查客户端设置或使用手动接入。','Check client settings or use manual setup.');
  return <div className="dp-register" data-registration={state ?? 'loading'}>
    <strong>{connected && <ShieldCheck size={16}/>}{name}</strong>
    <p role="status">{message}</p>
    <div className="dp-copy-actions">
      {connected && <button className="primary-button" data-connect-check="mcp" type="button" disabled={pending || busy}
        onClick={verify}>{t('复制验证指令','Copy verification request')}</button>}
      {state && <button type="button" data-register={connected ? 'remove' : state === 'absent' ? 'add' : 'status'}
        className={state === 'absent' ? 'primary-button' : 'text-button'} disabled={pending || busy}
        onClick={() => void apply(connected ? 'remove' : state === 'absent' ? 'add' : 'status')}>
        {connected ? t('移除接入','Remove') : state === 'absent' ? t('一键接入','Connect') : t('重新检查','Check again')}</button>}
    </div>
    {!connected && <details><summary>{t('手动接入','Manual setup')}</summary>{manual}</details>}
  </div>;
}
