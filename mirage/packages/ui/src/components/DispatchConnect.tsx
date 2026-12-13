import { AgentRegistration, DispatchPersonal } from './DispatchPersonal';
import { useState, useEffect, useRef } from 'react';
import { Check, ChevronDown, ChevronRight, Copy, FolderOpen, ShieldCheck, UserRound, Braces } from 'lucide-react';
import type { DispatchAPI } from '../api/client';
import { useLang } from '../i18n';

type Setup = Awaited<ReturnType<NonNullable<DispatchAPI['connectionSetup']>>>;
type Target = 'claude' | 'codex' | 'other';

export function DispatchConnect({ setup: base, busy, check, projectSetup, api, resume, addModel }: {
  api?: DispatchAPI;
  resume?: boolean;
  addModel?: () => void;
  setup?: Setup | null;
  busy: boolean;
  check: (method: 'mcp' | 'cli', project?: string, command?: string, label?: string) => void;
  projectSetup?: DispatchAPI['projectSetup'];
}) {
  const zh = useLang() === 'zh';
  const t = (cn: string, en: string) => (zh ? cn : en);
  const [choice, select] = useState<Target>('claude');
  useEffect(() => { if (base?.preferredHost) select(base.preferredHost); }, [base?.preferredHost]);
  const [importing, setImporting] = useState(false);
  const [selection, bind] = useState<Setup>();
  const [local, selectLocal] = useState(false);
  const [loading, load] = useState(false);
  const [prompt, show] = useState<'wizard' | 'invalid' | 'create'>();
  const setup = selection ?? base;
  const ready = (result: Setup) => {
    bind(result);
    selectLocal(false);
    show(undefined);
  };
  const choose = async (mode: 'personal' | 'choose') => {
    if (loading || !projectSetup) return;
    load(true);
    try {
      const result = await projectSetup(mode);
      if (!result) return;
      if (!result.project || !result.mcp) throw Error('Not bound');
      ready(result);
    } catch {
      show(mode === 'personal' ? (api?.createPersonal && addModel ? 'create' : 'wizard') : 'invalid');
    } finally { load(false); }
  };
  const resumed = useRef(false);
  useEffect(() => {
    if (resume && !resumed.current && base?.mcp && projectSetup) {
      resumed.current = true;
      void choose('personal');
    }
  }, [base, projectSetup, resume]);
  if (setup === undefined) return <p role="status">{t('正在检查安装包…', 'Checking installation…')}</p>;
  const names = {claude: 'Claude Code', codex: 'Codex', other: t('其他接入方式', 'Other options')};
  const projectMode = !!projectSetup;
  const conversation = choice === 'other' && setup?.call && !importing;
  const json = choice === 'other' && !conversation;
  const command = setup?.mcp?.[choice === 'other' ? 'json' : choice];
  const project = setup?.project;
  const server = project ? 'mirage-' + project.pin.slice(0, 12) : 'mirage-dispatch';
  const name = setup?.personal ? t('个人项目', 'Personal project') : project?.name;
  const wizard = prompt === 'wizard' && !!setup?.wizard;
  const terminal = setup?.terminal === 'powershell' ? 'PowerShell' : t('终端', 'Terminal');
  return (
    <section id="dispatch-connect-guide">
      {!setup?.mcp && (
        <p className="dp-note" role="alert">
          {setup?.temporary
            ? t('请先将 Mirage 安装到固定位置，再接入 Agent。', 'Install Mirage in a permanent location before connecting an agent.')
            : t('找不到内置调度服务，请重新安装完整的 Mirage 桌面版。', 'Bundled service missing. Reinstall the full Mirage desktop app.')}
        </p>
      )}
      {command && (
        <>
          {projectMode && (
            <div className="dp-box dp-grant dp-guide">
              <strong>
                {project ? <ShieldCheck size={16} /> : <FolderOpen size={16} />}
                <span>{project ? name : prompt === 'create' ? t('创建个人项目','Create personal project') : local ? t('仅本地工具', 'Local tools only') : t('选择派工项目', 'Choose a project')}</span>
                {(project || local) && <button type="button" className="text-button" data-project="clear"
                  disabled={loading} onClick={() => { bind(undefined); selectLocal(false); show(undefined); setImporting(false); }}>
                  {t('切换', 'Change')}</button>}
              </strong>
              {local ? <p>{t('只可检查连接、计数和处理 JSON。', 'Verification, line counting and JSON only.')}</p> : project && !prompt ? <>
                <p data-project-scope>
                  {project.external.length
                    ? t('可派工 · ', 'Authorized briefs · ') + project.external.map(key => ({summarize:t('摘要','Summary'),review:t('审阅','Review'),extract:t('提取','Extraction')} as Record<string,string>)[key] ?? key).join(' · ')
                    : t('此项目只授权了本地工具。', 'This project allows local tools only.')}
                </p>
                <p>{t('使用该连接的会话可读取项目任务结果', 'Sessions with this connection can read project results')}
                  {project.external.length ? t('，派工会使用项目额度。', ' and may use project credits.') : t('。', '.')}</p>
                {setup.reuse === 'changed' ? <p role="alert">{t('模型、账号或网关配置已变更，个人项目已暂停。请恢复原配置。', 'Model, account or gateway changed. Restore the original settings to resume.')}</p> :
                  setup.reuse && <p data-reuse>{setup.reuse.provider} · {setup.reuse.model}
                    {setup.attemptLimit && t(' · 累计上限 ' + setup.attemptLimit + ' 次', ' · ' + setup.attemptLimit + ' total attempts')}</p>}
                {setup.personal && !setup.reuse && <button type="button" className="text-button" data-project="adjust"
                  onClick={() => show('wizard')}>{t('添加模型或 Agent', 'Add a model or agent')}</button>}
              </> : <>
                {!prompt && !loading && <div className="dp-project-actions">
                  <button type="button" data-project="personal" disabled={loading}
                    onClick={() => void choose('personal')}>
                    <UserRound size={17}/><span>{t('个人项目', 'Personal project')}
                      <small>{t('选择模型、任务类型和调用上限', 'Choose a model, tasks and an attempt limit')}</small>
                    </span><ChevronRight size={15}/>
                  </button>
                  <button type="button" data-project="choose" disabled={loading}
                    onClick={() => void choose('choose')}>
                    <FolderOpen size={17}/><span>{t('已有项目', 'Existing project')}
                      <small>{t('沿用项目的模型、授权和额度', 'Reuse project grants, models and limits')}</small>
                    </span><ChevronRight size={15}/>
                  </button>
                  <button type="button" data-project="local" disabled={loading}
                    onClick={() => selectLocal(true)}>
                    <Braces size={17}/><span>{t('试用本地工具', 'Try local tools')}
                      <small>{t('只做计数和 JSON 整理，无需模型', 'Count lines or format JSON without a model')}</small>
                    </span><ChevronRight size={15}/>
                  </button>
                </div>}
                {loading && <p role="status">{t('正在核对项目授权…', 'Checking grants…')}</p>}
                {prompt === 'invalid' && <p role="alert">{t('找不到有效授权。请选择含 .agent-dispatch 的工作目录或其配置文件夹。', 'Select a workspace containing .agent-dispatch or its configuration folder.')}</p>}
                {prompt === 'invalid' && <button type="button" className="text-button" data-project="choose"
                  disabled={loading} onClick={() => void choose('choose')}>{t('重新选择', 'Choose again')}</button>}
                {prompt === 'create' && api && addModel &&
                  <DispatchPersonal api={api} ready={ready} addModel={addModel}/>}
                {wizard && <>
                  <p>{t('在终端运行向导，选择模型和额度池。只填环境变量名，不要粘贴密钥。', 'Run the built-in wizard in a terminal. Choose models and pools. Enter variable names only, never keys.')}</p>
                  <CopySetup key="wizard" command={setup.wizard!} json={false} wizard terminal={terminal} />
                  <button type="button" className="text-button" data-project="personal" disabled={loading}
                    onClick={() => void choose('personal')}>{t('已完成，继续接入', 'Continue after setup')}</button>
                </>}
                {prompt && <button type="button" className="text-button" data-project="dismiss"
                  onClick={() => show(undefined)}>{t('返回', 'Back')}</button>}
              </>}
            </div>
          )}
          {!loading && !prompt && (!projectMode || project || local) && <>
            <div className="dp-targets" role="group" aria-label={t('选择 Agent', 'Choose an agent')}>
              {(['claude','codex','other'] as const).map(id => (
                <button key={id} type="button" data-connect={id} aria-pressed={choice === id}
                  disabled={loading} onClick={() => { select(id); setImporting(false); }}>{names[id]}</button>
              ))}
            </div>
            <div className="dp-box dp-guide dp-steps">
              {conversation ? <div>
                <strong>{t('发给能执行命令的 Agent', 'Send to an agent that can run commands')}</strong>
                <p>{t('把接入指令粘贴到可信对话，即可验证并在这次对话里派工。指令含本机项目路径，不含密钥。',
                  'Paste into a trusted chat to verify and delegate in this session. Includes a local project path, no key.')}</p>
                <div className="dp-copy-actions">
                  <button type="button" className="primary-button" data-connect-check="cli" disabled={busy}
                    onClick={() => check('cli', project?.pin, setup?.call, name)}>
                    <Copy size={15}/>{t('复制接入指令','Copy connection request')}
                  </button>
                </div>
              </div> : choice !== 'other' && api?.registration ?
                <AgentRegistration key={choice + server} name={names[choice]} host={choice} pin={project?.pin}
                  register={api.registration} busy={busy} verify={() => check('mcp', project?.pin, undefined, name)}
                  manual={<>
                    <CopySetup key={choice + server} command={command} json={false} terminal={terminal}/>
                    <button type="button" className="text-button" data-connect-check="mcp" disabled={busy}
                      onClick={() => check('mcp', project?.pin, undefined, name)}>
                      <Copy size={14}/>{t('复制验证指令','Copy verification request')}
                    </button>
                  </>}/> : <>
                <div>
                  <strong><span>1</span>{json
                    ? t('导入客户端配置', 'Import client settings')
                    : t('在' + terminal + '运行', 'Run in ' + terminal)}</strong>
                  <p>{json ? t('在 mcpServers 中仅添加 ', 'Keep other mcpServers entries and add ') + server
                    : project ? t('为当前用户注册，仅绑定「' + name + '」。', 'Register for this user, bound to ' + name + ' only.')
                    : t('为 ' + names[choice] + ' 启用本地工具。', 'Enable local tools for ' + names[choice] + '.')}</p>
                  <CopySetup key={choice + server} command={command} json={json} terminal={terminal} />
                </div>
                <div>
                  <strong><span>2</span>{t('发到 Agent 新对话', 'Send in a new agent chat')}</strong>
                  <p>{t('重开客户端，粘贴验证指令并发送。结果会显示在这里。',
                        'Reopen the client, then paste and send the check. The result appears here.')}</p>
                  <button type="button" className="text-button" data-connect-check="mcp"
                    disabled={busy} onClick={() => check('mcp', project?.pin, undefined, name)}>
                    <Copy size={14} />{t('复制验证指令', 'Copy verification request')}
                  </button>
                </div>
              </>}
              {choice === 'other' && setup?.call && <div className="dp-alternate">
                <button type="button" className="text-button" data-connect={conversation ? 'json' : 'chat'}
                  onClick={() => setImporting(!importing)}>
                  {conversation ? t('改用客户端配置接入', 'Use client settings') : t('改用对话接入', 'Use a chat instruction')}
                  <ChevronRight size={14}/>
                </button>
              </div>}
            </div>
            {project && !conversation && <details className="dp-removal"><summary>{t('凭据与移除', 'Credentials and removal')}</summary>
              <p>{setup.reuse ? t('模型由本机网关提供，移除接入不会删除项目。','This project uses the local gateway. Disconnecting keeps project data.') : t('模型凭据由客户端通过项目指定的环境变量提供。授权变更后请重新接入。', 'Provide the project’s environment variables through the client. Reconnect if grants change.')}</p>
              <p>{t('移除时', 'To remove')} {json ? t('删除此配置项', 'delete this entry') : t('在终端运行', 'run in your terminal')}</p>
              <pre data-project-server>{json ? server : (choice === 'claude' ? 'claude mcp remove -s user ' : 'codex mcp remove ') + server}</pre>
            </details>}
          </>}
        </>
      )}
    </section>
  );
}

function CopySetup({command, json, terminal, wizard}: {wizard?: boolean; command: string; json: boolean; terminal: string}) {
  const zh = useLang() === 'zh';
  const t = (cn: string, en: string) => (zh ? cn : en);
  const [expanded, expand] = useState(false);
  const [copied, mark] = useState<'ok' | 'manual'>();
  const label = wizard ? t('复制向导命令', 'Copy wizard command') : json ? t('复制 MCP 配置', 'Copy MCP config')
    : t('复制接入命令', 'Copy setup command');
  return (
    <>
      <div className="dp-copy-actions">
        <button type="button" className="primary-button" data-copy-setup
          onClick={async () => {
            try { await navigator.clipboard.writeText(command); mark('ok'); }
            catch { expand(true); mark('manual'); }
          }}>
          {copied === 'ok' ? <Check size={15} /> : <Copy size={15} />}{label}
        </button>
        <button type="button" className="text-button" data-setup-preview
          aria-expanded={expanded} aria-controls="dispatch-setup-snippet" onClick={() => expand(!expanded)}>
          {expanded ? t('收起', 'Hide') : json ? t('查看配置', 'View config') : t('查看命令', 'View command')}
          <ChevronDown size={14} />
        </button>
      </div>
      <pre tabIndex={0} data-setup-snippet id="dispatch-setup-snippet" hidden={!expanded}>{command}</pre>
      {copied && <p role="status">{copied === 'manual'
        ? t('剪贴板不可用，请手动复制上方内容。', 'Clipboard unavailable. Copy the text above manually.')
        : json ? t('已复制。请合并到客户端设置并保存。', 'Copied. Merge into your client settings and save.')
          : t('已复制。请粘贴到' + terminal + '并运行。', 'Copied. Paste into ' + terminal + ' and run.')}</p>}
    </>
  );
}
