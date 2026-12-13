import { useState, type MouseEvent, type ReactNode } from 'react';
import { ChevronDown, Pin } from 'lucide-react';
import type { AgentId, AgentInfo } from '../api/client';
import { useLang } from '../i18n';

const pinKey = 'mirage-client-list-pins';

export function readClientPins(sandbox: boolean): Set<string> {
  if (sandbox || typeof window === 'undefined') return new Set();
  try {
    const ids: unknown = JSON.parse(window.localStorage.getItem(pinKey) ?? '[]');
    if (Array.isArray(ids)) return new Set(ids.filter(id => typeof id === 'string'));
  } catch { /* Private browsing or an invalid preference. */ }
  return new Set();
}

export function toggleClientPin(pins: ReadonlySet<string>, agent: AgentId, clients: AgentInfo[], sandbox: boolean) {
  // Persist only identifiers from the supported list. Pinning never edits an adapter or a client file.
  const next = new Set<string>(clients.filter(a => a.id === agent ? !pins.has(agent) : pins.has(a.id)).map(a => a.id));
  if (!sandbox) {
    try { window.localStorage.setItem(pinKey, JSON.stringify([...next])); }
    catch { /* Keep the choice for this view if storage is unavailable. */ }
  }
  return next;
}

export function isRowSurface(event: Pick<MouseEvent, 'target' | 'defaultPrevented'>) {
  return !event.defaultPrevented && !(event.target as Element).closest(
    'button,a,input,select,textarea,label,summary,[role="button"],[role="link"],[role="switch"]',
  );
}

function needsListing(a: AgentInfo, restart: boolean) {
  return a.detected || a.state === 'managed' || a.state === 'added' || a.state === 'conflict' ||
    (a.id === 'antigravity' && restart) || (!!a.issue && a.issue !== 'missing' && a.issue !== 'unsupported');
}

export function AgentList({ clients, filter, loading, failed, sandbox, restart, manual, clear, row }: {
  clients: AgentInfo[]; filter: string; loading: boolean; failed: boolean; sandbox: boolean; restart: boolean;
  manual: () => void; clear: () => void; row: (agent: AgentInfo, pin?: ReactNode) => ReactNode;
}) {
  const zh = useLang() === 'zh';
  const [pins, setPins] = useState(() => readClientPins(sandbox));
  const shown: ReactNode[] = [];
  const others: ReactNode[] = [];
  for (const a of clients) {
    if (filter && !(a.name + ' ' + a.id).toLowerCase().includes(filter)) continue;
    const listed = needsListing(a, restart);
    const pinned = pins.has(a.id);
    const title = pinned ? (zh ? '取消固定' : 'Unpin') : (zh ? '固定到列表，仅影响显示' : 'Pin to this list without changing client settings');
    const pin = (!listed || pinned) && <button type="button" className="agent-pin" data-agent="pin"
      title={title} aria-label={a.name + ' · ' + title} aria-pressed={pinned}
      onClick={() => setPins(toggleClientPin(pins, a.id, clients, sandbox))}>
      <Pin size={13} fill={pinned ? 'currentColor' : 'none'}/>
    </button>;
    const group = filter || listed || pinned ? shown : others;
    group.push(row(a, pin));
  }
  const scope = sandbox
    ? (zh ? '仅检测隔离目录内的配置和管理记录。' : 'Only sandbox settings and management records are checked.')
    : (zh ? '仅检查默认配置、常见安装位置和本机管理记录。' : 'Detection checks default settings, common install locations and local management records only.');
  const empty = !shown.length && !failed && !loading;
  return <section className="agent-panel">
    {filter && <div className="agent-filter" role="status">
      {zh ? '匹配客户端' : 'Matching clients'} · {shown.length}
      <button type="button" onClick={clear}>{zh ? '清除筛选' : 'Clear filter'}</button>
    </div>}
    {loading && <div className="agent-filter" role="status">{zh ? '正在检测客户端…' : 'Detecting clients…'}</div>}
    {empty && <div className="agent-empty" role="status">
      <strong>{filter ? (zh ? '没有匹配的客户端' : 'No matching clients') : (zh ? '尚未检测到客户端' : 'No clients detected')}</strong>
      <span>{filter ? (zh ? '搜索已包含未检测到的客户端，可尝试其他名称。' : 'Search includes undetected clients. Try another name.') : scope}</span>
      <button type="button" className="text-button" onClick={manual}>{zh ? '手动接入与密钥' : 'Setup & keys'}</button>
    </div>}
    {shown}
    {!!others.length && <details className="agent-others">
      <summary data-agent="undetected"><ChevronDown size={14}/>{zh ? '未检测到的客户端' : 'Undetected clients'} · {others.length}
        <span>{zh ? '展开后可手动固定' : 'Expand to pin clients'}</span>
      </summary>
      <p className="agent-scope">{!empty && scope}{' '}{zh ? '点击图钉可固定到列表，不会更改客户端配置。'
        : 'Pin a client to keep it in the list without changing its settings.'}</p>
      {others}
    </details>}
  </section>;
}
