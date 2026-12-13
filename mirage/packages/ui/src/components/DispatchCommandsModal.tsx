import { useState } from 'react';
import { Check, Copy, Search } from 'lucide-react';
import groups from '../dispatch-commands.json';
import { useLang } from '../i18n';
import { Prompt } from './Workspace';

export function DispatchCommandsModal({ close }: { close: () => void }) {
  const zh = useLang() === 'zh';
  const t = (cn: string, en: string) => (zh ? cn : en);
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState(0);
  const [copied, setCopied] = useState('');

  const term = query.trim().toLowerCase();
  const rows = groups.flatMap((g, i) =>
    Object.entries(g.entries).filter(([key, help]) =>
      term ? [key, help, g.en, g.zh].join(' ').toLowerCase().includes(term) : i === tab,
    ),
  );

  return (
    <Prompt title={t('CLI 命令参考', 'CLI Command Reference')} close={close}>
      <div className="dh-cmd-modal" data-dispatch="cli">
        <div className="dh-cmd-search">
          <Search size={14} />
          <input
            type="search"
            value={query}
            placeholder={t('搜索命令或用途…', 'Search commands or purpose…')}
            aria-label={t('搜索命令', 'Search commands')}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <div className="dh-cmd-tabs" role="group" aria-label={t('命令分类', 'Categories')}>
          {groups.map((g, i) => (
            <button
              key={g.en}
              type="button"
              className="dh-pill-toggle"
              aria-pressed={!term && tab === i}
              onClick={() => {
                setQuery('');
                setTab(i);
              }}
            >
              {zh ? g.zh : g.en}
            </button>
          ))}
        </div>
        <div className="dh-cmd-list">
          {rows.length === 0 ? (
            <p className="dh-sub" role="status">
              {t('没有匹配的命令', 'No matching commands')}
            </p>
          ) : (
            rows.map(([key, help]) => {
              const command = `agent-dispatch ${key} --help`;
              return (
                <div key={key} className="dh-cmd-row">
                  <code>{key}</code>
                  <span>{zh ? help : command}</span>
                  <button
                    type="button"
                    className="text-button"
                    data-command={key}
                    title={command}
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(command);
                        setCopied(key);
                        window.setTimeout(() => setCopied(''), 1600);
                      } catch {
                        /* ignore */
                      }
                    }}
                  >
                    {copied === key ? <Check size={14} /> : <Copy size={14} />}
                  </button>
                </div>
              );
            })
          )}
        </div>
      </div>
    </Prompt>
  );
}
