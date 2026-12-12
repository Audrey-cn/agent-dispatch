import { useEffect, useId, useState } from 'react';
import { createPortal } from 'react-dom';
import { Bot, Boxes, Orbit } from 'lucide-react';
import type { AgentId, AgentInfo } from '../api/client';
import { useLang } from '../i18n';
import { MirageLogo } from './MirageLogo';

const palettes = {
  antigravity: ['#1ebdb8', '#2358e3', '#8e76ff'],
  codex: ['#3abfee', '#2950da', '#69e6fd'],
  gemini: ['#488cf4', '#7140c2', '#e891ff'],
  claude: ['#d96058', '#9c393b', '#ffbb79'],
  opencode: ['#9b8dc4', '#3f4c70', '#cef6ec'],
  pi: ['#b176ea', '#682c94', '#f5baf2'],
  hermes: ['#14b4a5', '#14525c', '#b9ece7'],
  grokbuild: ['#809db9', '#252949', '#dae9ff'],
  'claude-desktop': ['#d96058', '#9c393b', '#ffbb79'],
} satisfies Record<AgentId, [string, string, string]>;
const order = Object.keys(palettes) as AgentId[];
const brand = (id: AgentId) => id === 'claude-desktop' ? 'claude' : id;

export function AgentLogo({ id }: { id: AgentId }) {
  const Icon = id === 'hermes' ? Bot : id === 'pi' ? Orbit : id === 'grokbuild' ? Boxes : undefined;
  return <span aria-hidden="true" className="agent-logo" data-brand={brand(id)}>{Icon && <Icon />}</span>;
}

// The artwork is entirely local. Each band uses its own client palette and scales with the number of brands.
function Waves({ ids, selected }: { ids: AgentId[]; selected?: AgentId }) {
  const prefix = useId();
  const url = (key: string) => 'url(#' + prefix + key + ')';
  const [a, b, c] = palettes[selected ?? 'codex'];
  const width = 512 / Math.max(1, ids.length);
  const stripes = ids.map((id, i) => ({ id, left: 144 + width * i, palette: palettes[id] }));
  const light = (x: number, y: number, w: number, h: number, key: string, opacity: number) =>
    <ellipse cx={x} cy={y} rx={w} ry={h} opacity={opacity} fill={url(key)}/>;
  const glow = (key: string, color: string) => <radialGradient id={prefix + key}>
    <stop stopColor={color}/><stop offset="1" stopColor={color} stopOpacity="0"/>
  </radialGradient>;
  return <svg aria-hidden="true" preserveAspectRatio="none" viewBox="0 0 800 100">
    <defs>
      {glow('a', a)}{glow('b', b)}{glow('c', c)}
      <linearGradient id={prefix + 'arc'}>
        <stop stopColor="#fff" stopOpacity="0"/><stop offset=".28" stopColor="#cdfdff" stopOpacity=".25"/>
        <stop offset=".47" stopColor="#fff" stopOpacity=".05"/><stop offset=".91" stopColor="#fff" stopOpacity=".31"/>
        <stop offset="1" stopColor="#fff" stopOpacity="0"/>
      </linearGradient>
      <linearGradient id={prefix + 'shade'} x2=".1" y2="1">
        <stop stopColor="#0d1127" stopOpacity="0"/><stop offset=".56" stopColor="#0b1328" stopOpacity=".72"/>
        <stop offset=".94" stopColor="#141b39" stopOpacity=".04"/>
      </linearGradient>
      <linearGradient id={prefix + 'band'}>
        {stripes.length ? stripes.map(({ id, left, palette }) =>
          <stop key={id} offset={(left + width / 2) / 800} stopColor={palette[0]}/>)
          : <><stop stopColor={a}/><stop offset=".51" stopColor={c}/><stop offset="1" stopColor={a}/></>}
      </linearGradient>
      {stripes.map(({ id, palette: [base, shadow, edge] }) => <g key={id}>
        {glow(id + 'top', shadow)}{glow(id + 'base', base)}{glow(id + 'glow', edge)}
        <linearGradient id={prefix + id} y1=".13" y2=".53">
          <stop stopColor={edge} stopOpacity=".56"/><stop offset=".16" stopColor={base} stopOpacity=".26"/>
          <stop offset=".36" stopColor="#171930" stopOpacity=".34"/><stop offset=".64" stopColor="#14172b" stopOpacity=".33"/>
          <stop offset=".91" stopColor={base} stopOpacity=".28"/><stop offset="1" stopColor={edge} stopOpacity=".6"/>
        </linearGradient>
      </g>)}
    </defs>
    <rect width="800" height="100" fill="#111728"/>
    {stripes.length ? <>
      <rect width="800" height="100" fill={url('band')} opacity=".44"/>
      {stripes.map(({ id, left }) => <g key={id}>
        {light(left + width * .62, 15, width, 126, id + 'top', .95)}
        {light(left + width * .32, 100, width, 107, id + 'base', .84)}
      </g>)}
    </> : <>
      {light(414, 110, 354, 166, 'b', .95)}{light(375, -5, 282, 130, 'a', .76)}
      {light(240, 109, 161, 73, 'c', .82)}{light(581, -34, 177, 102, 'c', .79)}
    </>}
    <g stroke={url('arc')} fill={url('shade')}>
      <path d="M-10 86 C140 15 245 141 428 58 S701 -38 810 34 V111 H-10 Z" opacity=".77"/>
      <path d="M-10 92 C160 118 202 -26 408 27 S669 128 810 62 V-12 H-10 Z" opacity=".65"/>
      <path d="M-10 42 C201 110 232 138 389 91 S640 -22 810 50 V110 H-10 Z" fill={url('band')} opacity=".3"/>
      {Array.from({ length: 24 }, (_, i) => {
        const t = i / 23;
        const d = ['M0', 34 + 62*t, 'C174', 10 + 63*t, 171, 171 - 33*t, 384, 72 + 49*t, 'S603', -68 + 93*t, 807, 44 - 34*t];
        return <path key={i} d={d.join(' ')} fill="none" opacity=".4" strokeWidth=".7"/>;
      })}
    </g>
    {stripes.map(({ id, left, palette }) => <g key={id} transform={'translate(' + left + ' 0) scale(' + width / 100 + ' 1)'}>
      <path d="M25 -2 L125 -2 Q114 36 75 102 L-25 102 Q14 36 25 -2Z" fill={url(id)} opacity=".92"/>
      <path d="M25 -2 Q14 36 -25 102" stroke={palette[2]} strokeOpacity=".46" fill="none"/>
      {light(36, 112, 68, 57, id + 'glow', .53)}{light(88, -14, 62, 65, id + 'glow', .45)}
    </g>)}
    {!stripes.length && <g fill={url('arc')} opacity=".22">
      {[0, 73, 146, 219].map(x => <path key={x} transform={'translate(' + x + ' 0)'}
        d="M-67 111 C84 67 110 46 165 -16 L269 -15 C200 2 169 90 -3 118 Z M416 114 C490 107 556 28 672 -5 H586 C509 55 478 45 416 114Z"/>)}
    </g>}
  </svg>;
}

export function AgentPoster({ selected, managed, label }: {
  selected?: AgentInfo; managed: AgentInfo[]; label: (agent: AgentInfo) => string;
}) {
  const zh = useLang() === 'zh';
  const [host, setHost] = useState<HTMLElement | null>(null);
  useEffect(() => setHost(document.getElementById('agent-banner-host')), []);
  if (!host) return null;
  const solo = selected ?? (managed.length === 1 ? managed[0] : undefined);
  const ids = solo ? [] : order.filter(id => managed.some(agent => brand(agent.id) === id));
  const key = solo?.id ?? (ids.length ? 'joint' : 'idle');
  return createPortal(
    <div className="agent-poster" aria-hidden="true" data-agent-banner={key} key={solo?.id ?? ids.join('-')}
      data-muted={!!solo && !managed.some(agent => agent.id === solo.id)}>
      <Waves ids={ids} selected={solo?.id}/>
      {ids.length ? <div className="agent-brands">{ids.map(id => <AgentLogo key={id} id={id}/>)}</div>
        : <div className="agent-solo">
          {solo ? <AgentLogo id={solo.id}/> : <MirageLogo size={37}/>}
          <div><b>{solo?.name ?? 'Mirage'}</b>
            <small>{solo ? label(solo) : zh ? '尚未接管客户端' : 'No managed clients'}</small>
          </div>
        </div>}
    </div>, host,
  );
}
