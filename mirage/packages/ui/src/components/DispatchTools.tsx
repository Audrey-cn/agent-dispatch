import { useEffect, useState } from 'react';
import { Check, Copy, Play, Search, Terminal, Waypoints } from 'lucide-react';
import type { DispatchAPI } from '../api/client';
import { useLang } from '../i18n';
import groups from '../dispatch-commands.json';
import type { Page } from './Workspace';

type Demo = NonNullable<DispatchAPI['demo']>;
type Scenario = Parameters<Demo>[0];

export default function DispatchTools({api, navigate}: {api: DispatchAPI; navigate: (page: Page) => void}) {
  const zh = useLang() === 'zh';
  const t = (cn: string, en: string) => zh ? cn : en;
  const [status, setStatus] = useState<Awaited<ReturnType<DispatchAPI['status']>>>();
  const [scenario, select] = useState<Scenario>('recover');
  const [busy, setBusy] = useState(false);
  const [receipt, show] = useState<Awaited<ReturnType<Demo>> | null>();
  const [query, search] = useState('');
  const [tab, choose] = useState(0);
  const [installer, setInstaller] = useState<string>();
  const [copied, mark] = useState('');
  useEffect(() => {
    let alive = true;
    void api.connectionSetup?.().then(s => { if (alive) setInstaller(s.cli); }, () => {});
    void api.status().then(s => { if (alive) setStatus(s); }, () => {
      if (alive) setStatus({available:false, routes:[]});
    });
    return () => { alive = false; };
  }, [api]);
  async function rehearse() {
    if (!api.demo || busy) return;
    setBusy(true);
    show(undefined);
    try { show(await api.demo(scenario)); }
    catch { show(null); }
    finally { setBusy(false); }
  }
  const term = query.trim().toLowerCase();
  const rows = groups.flatMap((g, i) => Object.entries(g.entries)
    .filter(([key, help]) => term ? [key, help, g.en, g.zh].join(' ').toLowerCase().includes(term) : i === tab));
  return <div className="dispatch-tools" data-dispatch="tools">
    <section className="tool-runtime">
      <div>
        <h2><Waypoints size={17}/> Agent Dispatch {status?.available && <small>v{status.version}</small>}</h2>
        <p>{!status ? t('检测引擎中…','Checking engine…') : !status.available ? t('调度引擎不可用','Engine unavailable') :
          [status.routes.length + t(' 条可用路由',' available routes'), status.claudeAvailable ? t('Claude Code 已就绪','Claude Code ready') : t('未检测到 Claude Code','Claude Code unavailable')].join(' · ')}</p>
        <div className="tool-shortcuts">
          {(['routing','queue','inspector'] as const).map((id,i) =>
            <button key={id} type="button" onClick={() => navigate(id)}>
              {[t('配置路由','Routes'), t('执行与验收','Review'), t('请求与用量','Usage')][i]}</button>)}
        </div>
      </div>
      <div>
        <h2>{t('离线演练','Offline rehearsal')}</h2>
        <p>{t('用本机样例练习验收与重试。无需模型，不写入任务记录。','Practise verification and retries locally. No model calls or task history entries.')}</p>
        <div className="tool-shortcuts">
          <select aria-label={t('演练场景','Scenario')} disabled={busy} value={scenario} onChange={e => {show(undefined);select(e.target.value as Scenario);}}>
            <option value="ok">{t('一次通过','First try')}</option>
            <option value="recover">{t('重试后通过','Retry succeeds')}</option>
            <option value="exhausted">{t('耗尽重试','Retries exhausted')}</option>
          </select>
          <button type="button" className="primary" data-dispatch="demo" disabled={busy || !api.demo || !status?.available} onClick={() => void rehearse()}>
            <Play size={13}/>{busy ? t('演练中…','Running…') : t('运行演练','Run')}</button>
        </div>
        {receipt !== undefined && <p data-dispatch="demo-result" role="status">{!receipt ? t('演练不可用，请检查引擎版本。','Check the engine version.') :
          [...receipt.attempts.map(v => v === 'verified' ? t('验证通过','Verified') : t('缺少产物','Missing output')),
           receipt.outcome === 'accepted' ? t('已验收','Accepted') : t('停止重试','Stopped')].join(' → ')}</p>}
      </div>
    </section>
    <details className="tool-guide" open>
      <summary data-dispatch="cli"><Terminal size={17}/>{t('独立命令行参考','Standalone CLI reference')}
        <small>{groups.reduce((count,g) => count + Object.keys(g.entries).length,0)} {t('条命令','commands')}</small>
      </summary>
      <header><h2>{t('按用途查找','Browse by purpose')}</h2>
        <label><Search size={15}/><input type="search" placeholder={t('查找命令或用途','Find command')} aria-label={t('查找命令','Search commands')} value={query} onChange={e => search(e.target.value)}/></label></header>
      <p>{t('仅在终端独立使用时需要安装。Agent 派工直接使用内置功能。', 'Only needed for standalone terminal use. Agents use the built-in dispatcher.')}</p>
      {installer && <div className="tool-shortcuts">
        <button type="button" data-install-cli onClick={async () => {
          try { await navigator.clipboard.writeText(installer); mark('install-cli'); }
          catch { mark('!install-cli'); }
        }}>{copied === 'install-cli' ? <Check size={15}/> : <Copy size={15}/>}
          {t('复制安装命令', 'Copy install command')}</button>
        <small>{t('需要 uv，会安装或更新当前用户的命令行工具。','Requires uv. Installs or updates the CLI for the current user.')}</small>
        {copied === '!install-cli' && <code role="alert">{installer}</code>}
      </div>}
      <div className="tool-shortcuts">{groups.map((group, i) =>
        <button key={group.en} type="button" aria-pressed={!term && tab===i} onClick={() => {search('');choose(i);}}>{t(group.zh,group.en)}</button>)}</div>
      {!rows.length && <p role="status">{t('没有匹配的命令','No matching commands')}</p>}
      {rows.map(([key, help]) => {
        const command = 'agent-dispatch ' + key + ' --help';
        return <div key={key} className="tool-entry">
          <code>{key}</code><span>{zh ? help : command}</span>
          <button type="button" data-command={key} title={command} aria-label={t('复制 ','Copy ') + command}
            onClick={async () => {
              try {await navigator.clipboard.writeText(command); mark(key);}
              catch {mark('!' + key);}
            }}>{copied === key ? <Check size={15}/> : <Copy size={15}/>}</button>
          {copied === '!' + key && <code role="alert">{command}</code>}
        </div>;
      })}
    </details>
  </div>;
}
