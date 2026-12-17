import { useState, type MouseEvent, type ReactNode } from 'react';
import { ChevronDown, Pin } from 'lucide-react';
import type { AgentId, AgentInfo } from '../api/client';
import { useLang } from '../i18n';
import { brand } from './AgentPoster';

const pinKey = 'dispatch-client-list-pins';

// Group only for display. Preserve the first occurrence of each family and
// the original adapter identities, including separate desktop / CLI settings.
const relatedBrands: Partial<Record<AgentId, AgentId>> = {
  gemini: 'antigravity', omp: 'pi', codebuddy: 'workbuddy',
};

export function groupClientFamilies<T>(items: readonly T[], identify: (item: T) => AgentId) {
  const families = new Map<AgentId, T[]>();
  for (const item of items) {
    const id = brand(identify(item));
    const family = relatedBrands[id] ?? id;
    const group = families.get(family);
    if (group) group.push(item);
    else families.set(family, [item]);
  }
  return [...families.values()].flat();
}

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

// The backend advertises capability independently of the current inventory. Older
// adapters only expose actions, which can be empty when a client is missing or locked.
export function canManageDefault(a: AgentInfo) {
  if (a.id === 'antigravity') return true;
  if (a.state === 'assisted') return false;
  if (a.defaultCapable !== undefined) return a.defaultCapable;
  if (a.actions.includes('takeover') || a.state === 'managed') return true;
  return a.state !== 'added' && !a.actions.includes('add');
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
  const shown: AgentInfo[] = [];
  const others: AgentInfo[] = [];
  const manualClients: AgentInfo[] = [];
  for (const a of clients) {
    if (filter && !(a.name + ' ' + a.id).toLowerCase().includes(filter)) continue;
    if (filter) shown.push(a);
    else if (!canManageDefault(a)) manualClients.push(a);
    else if (needsListing(a, restart) || pins.has(a.id)) shown.push(a);
    else others.push(a);
  }
  const renderRows = (items: AgentInfo[]) => groupClientFamilies(items, a => a.id).map(a => {
    // A pinned client must never acquire permission to change its default.
    if (!canManageDefault(a)) return row(a);
    const listed = needsListing(a, restart);
    const pinned = pins.has(a.id);
    const title = pinned ? (zh ? '取消固定' : 'Unpin') : (zh ? '固定到列表，仅影响显示' : 'Pin to this list without changing client settings');
    const pin = (!listed || pinned) && <button type="button" className="agent-pin" data-agent="pin"
      title={title} aria-label={a.name + ' · ' + title} aria-pressed={pinned}
      onClick={() => setPins(toggleClientPin(pins, a.id, clients, sandbox))}>
      <Pin size={13} fill={pinned ? 'currentColor' : 'none'}/>
    </button>;
    return row(a, pin);
  });
  const rank = (a: AgentInfo) => a.state === 'conflict' ? 0 : a.state === 'added' ? 1 : a.detected ? 2 : 3;
  const optional = renderRows(manualClients.sort((a, b) => rank(a) - rank(b)));
  const registered = manualClients.filter(a => a.state === 'added').length;
  const conflicts = manualClients.filter(a => a.state === 'conflict').length;
  const foundManual = manualClients.some(a => needsListing(a, false));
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
      <strong>{filter ? (zh ? '没有匹配的客户端' : 'No matching clients') :
        foundManual ? (zh ? '尚未检测到可接管的客户端' : 'No clients available for takeover') :
        (zh ? '尚未检测到客户端' : 'No clients detected')}</strong>
      <span>{filter ? (zh ? '搜索已包含未检测到的客户端，可尝试其他名称。' : 'Search includes undetected clients. Try another name.') :
        foundManual ? (zh ? '展开下方的「手动接入」，在客户端选择 Dispatch。' : 'Expand Manual setup below to select Dispatch in your client.') : scope}</span>
      <button type="button" className="text-button" onClick={manual}>{zh ? '手动接入与密钥' : 'Setup & keys'}</button>
    </div>}
    {renderRows(shown)}
    {!!optional.length && <details className="agent-others agent-manual">
      <summary data-agent="manual-group">
        <ChevronDown size={14}/>{zh ? '手动接入' : 'Manual setup'} · {optional.length}
        {!failed && !!registered && <small>{zh ? '已添加 ' : 'Added '}{registered}</small>}
        {!failed && !!conflicts && <small className="agent-issue">{zh ? '待核对 ' : 'Review '}{conflicts}</small>}
        <span>{zh ? '在客户端选择模型' : 'Choose in the client'}</span>
      </summary>
      <p className="agent-scope">{zh ? '这些客户端需要手动选择 Dispatch，不参与批量接管。'
        : 'Select Dispatch in these clients yourself. Batch setup leaves them unchanged.'}</p>
      {optional}
    </details>}
    {!!others.length && <details className="agent-others">
      <summary data-agent="undetected"><ChevronDown size={14}/>{zh ? '未检测到的客户端' : 'Undetected clients'} · {others.length}
        <span>{zh ? '展开后可手动固定' : 'Expand to pin clients'}</span>
      </summary>
      <p className="agent-scope">{!empty && scope}{' '}{zh ? '点击图钉可固定到列表，不会更改客户端配置。'
        : 'Pin a client to keep it in the list without changing its settings.'}</p>
      {renderRows(others)}
    </details>}
  </section>;
}
