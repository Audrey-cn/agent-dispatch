import { useState } from 'react';
import { Check, ChevronDown, Copy } from 'lucide-react';
import type { DispatchAPI } from '../api/client';
import { useLang } from '../i18n';

type Setup = Awaited<ReturnType<NonNullable<DispatchAPI['connectionSetup']>>>;
type Target = 'claude' | 'codex' | 'json' | 'cli';

export function DispatchConnect({ setup, busy, check }: {
  setup?: Setup | null;
  busy: boolean;
  check: (method: 'mcp' | 'cli') => void;
}) {
  const zh = useLang() === 'zh';
  const t = (cn: string, en: string) => (zh ? cn : en);
  const [choice, select] = useState<Target>('claude');
  if (setup === undefined) return <p role="status">{t('正在检查安装包…', 'Checking installation…')}</p>;
  const targets = [
    ...(setup?.mcp ? ['claude', 'codex', 'json'] as const : []),
    ...(setup?.cli ? ['cli'] as const : []),
  ];
  const target = targets.includes(choice) ? choice : targets[0] ?? 'claude';
  const names = { claude: 'Claude Code', codex: 'Codex', json: t('其他', 'Other'), cli: t('独立 CLI', 'CLI') };
  const command = target === 'cli' ? setup?.cli : setup?.mcp?.[target];
  const cli = target === 'cli';
  const json = target === 'json';
  const terminal = setup?.terminal === 'powershell' ? 'PowerShell' : t('终端', 'Terminal');
  return (
    <section id="dispatch-connect-guide">
      {!setup?.mcp && (
        <p className="dp-note" role="alert">
          {setup?.temporary
            ? t('请先将 Mirage 安装到固定位置，再接入 MCP。', 'Install Mirage in a permanent location before connecting MCP.')
            : t('找不到内置 MCP 服务，请重新安装完整的 Mirage 桌面版。', 'Bundled MCP service missing. Reinstall the full Mirage desktop app.')}
        </p>
      )}
      {command && (
        <>
          {targets.length > 1 && (
            <div className="dp-targets" role="group" aria-label={t('接入方式', 'Connection method')}>
              {targets.map(id => (
                <button key={id} type="button" data-connect={id} aria-pressed={target === id}
                  onClick={() => select(id)}>{names[id]}</button>
              ))}
            </div>
          )}
          <div className="dp-box dp-guide dp-steps">
            <div>
              <strong><span>1</span>{json
                ? t('合并到客户端的 MCP 配置', 'Merge into the client’s MCP settings')
                : t('在' + terminal + '运行', 'Run in ' + terminal)}</strong>
              <p>{cli
                ? t('需安装 uv。运行后将为当前用户安装或更新完整的 Dispatch 命令行和 MCP 依赖。',
                    'Requires uv. Installs or updates the full Dispatch CLI and MCP dependencies for this user.')
                : json
                  ? t('适用于支持 mcpServers 的客户端。保留已有服务，仅添加 mirage-dispatch。',
                      'For clients that support mcpServers. Add mirage-dispatch alongside existing servers.')
                  : t('用 ' + names[target] + ' 命令行接入，当前用户的所有项目可用。',
                      'Use the installed ' + names[target] + ' CLI to add the bundled MCP server for this user.')}</p>
              <CopySetup key={target} command={command} json={json} cli={cli} terminal={terminal} />
            </div>
            <div>
              <strong><span>2</span>{t('发到 Agent 新对话', 'Send in a new agent chat')}</strong>
              <p>{t('重开客户端，粘贴检查指令并发送。这里会显示验证结果。',
                    'Reopen the client, then paste and send the check. A receipt confirms access.')}</p>
              <button type="button" className="text-button" data-connect-check={cli ? 'cli' : 'mcp'}
                disabled={busy} onClick={() => check(cli ? 'cli' : 'mcp')}>
                <Copy size={14} />{t('复制检查指令', 'Copy check instruction')}
              </button>
            </div>
          </div>
          <p className="dp-note">{cli
            ? t('项目派工沿用项目授权。检查接入无需初始化项目。', 'Jobs use project permissions. Checking access needs no project.')
            : t('内置 MCP 可检查接入、计数和处理 JSON。项目派工用独立 CLI。',
                'Built-in MCP supports verification, local counting and JSON tools. Use the standalone CLI for project jobs.')}</p>
        </>
      )}
    </section>
  );
}

function CopySetup({command, json, cli, terminal}: {command: string; json: boolean; cli: boolean; terminal: string}) {
  const zh = useLang() === 'zh';
  const t = (cn: string, en: string) => (zh ? cn : en);
  const [expanded, expand] = useState(false);
  const [copied, mark] = useState<'ok' | 'manual'>();
  const label = json ? t('复制 MCP 配置', 'Copy MCP config')
    : cli ? t('复制安装命令', 'Copy install command') : t('复制接入命令', 'Copy setup command');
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
