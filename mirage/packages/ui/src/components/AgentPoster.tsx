import { memo, useId } from 'react';
import type { AgentId } from '../api/client';

const palettes = {
  antigravity: ['#1ebdb8', '#2358e3', '#8e76ff'],
  codex: ['#3abfee', '#2950da', '#69e6fd'],
  gemini: ['#488cf4', '#7140c2', '#e891ff'],
  claude: ['#d96058', '#9c393b', '#ffbb79'],
  opencode: ['#9b8dc4', '#3f4c70', '#cef6ec'],
  pi: ['#b176ea', '#682c94', '#f5baf2'],
  hermes: ['#14b4a5', '#14525c', '#b9ece7'],
  grokbuild: ['#809db9', '#252949', '#dae9ff'],
  openclaw: ['#e74251', '#76272d', '#fcb25d'],
  mcode: ['#4d62ed', '#483788', '#e592bc'],
  kimi: ['#5479e7', '#1e3b77', '#89d7fd'],
  dsh: ['#4d8aff', '#303d94', '#59d0e6'],
  omp: ['#25b8ad', '#2c6582', '#6cafff'],
  copilot: ['#8a93db', '#403466', '#86b2ff'],
  workbuddy: ['#16ab91', '#14678f', '#a1efd8'],
  codebuddy: ['#4875da', '#2b3487', '#9accfe'],
  zcode: ['#9467d1', '#4d348b', '#e1b9fc'],
  qoder: ['#18a67f', '#1c504b', '#6dde95'],
} satisfies Record<string, [string, string, string]>;
type Brand = keyof typeof palettes;
export function brand(id: AgentId): Brand {
  switch (id) {
    case 'claude-desktop': return 'claude';
    case 'copilot-vscode': return 'copilot';
    case 'workbuddy-global': return 'workbuddy';
    case 'qoder-cn': return 'qoder';
    default: return id;
  }
}

export function AgentLogo({ id }: { id: AgentId }) {
  return <span aria-hidden="true" className="agent-logo" data-brand={brand(id)}/>;
}


// Keep the brand artwork on the client row. No multi-client flag or network request.
export const AgentPoster = memo(function AgentPoster({id}: {id: AgentId}) {
  const prefix = useId();
  const client = brand(id);
  const [first, shade, edge] = palettes[client];
  const fill = (key: string) => 'url(#' + prefix + key + ')';
  const phase = Object.keys(palettes).indexOf(client);
  return <svg className="agent-row-art" data-agent-art={id} aria-hidden="true" viewBox="0 0 540 90" preserveAspectRatio="none">
    <defs>
      <linearGradient id={prefix+'b'} x2="0.8" y2="1">
        <stop stopColor={shade}/><stop offset=".51" stopColor={first}/><stop offset="1" stopColor={shade}/>
      </linearGradient>
      <linearGradient id={prefix+'a'}>
        <stop stopColor={shade}/><stop offset=".37" stopColor={edge}/><stop offset=".67" stopColor={first}/>
        <stop offset=".93" stopColor={edge}/>
      </linearGradient>
    </defs>
    <g transform={phase % 2 ? 'translate(0 90) scale(1 -1)' : undefined}>
      <path d="M-4 72 C138 3 207 128 320 51 S493 -20 560 24 V104 H-4Z" fill={fill('b')} opacity=".48"/>
      <path d="M0 78 C108 107 136 1 271 30 S456 112 552 36 V-2 H0Z" fill={fill('b')} opacity=".3"/>
      <g stroke={fill('a')} strokeWidth=".85" fill="none">
        {Array.from({length:14},(_,i) => {
          const t = i/13;
          const lift = (phase % 5) * 11;
          return <path key={i} d={['M0',31+50*t,'C110',4+lift+53*t,130,116-30*t,257,52+42*t,
            'S420',-53+lift+78*t,540,42-30*t].join(' ')} opacity=".85"/>;
        })}
      </g>
    </g>
  </svg>;
});
