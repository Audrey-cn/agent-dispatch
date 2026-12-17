import { memo, useId, type ReactNode } from 'react';
import type { AgentId } from '../api/client';

type Brand = Exclude<AgentId, 'claude-desktop' | 'copilot-vscode' | 'workbuddy-global' | `qoder-${string}`>;
export function brand(id: AgentId): Brand {
  switch (id) {
    case 'claude-desktop': return 'claude';
    case 'copilot-vscode': return 'copilot';
    case 'workbuddy-global': return 'workbuddy';
    case 'qoder-cn': case 'qoder-desktop': case 'qoder-desktop-cn': return 'qoder';
    default: return id;
  }
}

export function AgentLogo({ id }: { id: AgentId }) {
  return <span aria-hidden="true" className="agent-logo" data-brand={brand(id)}/>;
}

// Each plate has its own composition. Keep the focal point inside the middle 240 × 66.
type Paint = { ink: string; light: string; sun: string };
type Plate = [string, string, string, (p: Paint) => ReactNode];
function repeat(n: number, draw: (i: number) => ReactNode) {
  return Array.from({length:n}, (_,i) => <g key={i}>{draw(i)}</g>);
}
function sky(n: number, color='#fff') {
  return repeat(n,i => <circle cx={35+(i*127)%407} cy={4+(i*i*17+i*13)%85} r={i%5===0?1.12:.56} fill={color} opacity={.4+i%5*.13}/>);
}

const art: Record<AgentId, Plate> = {
  antigravity: ['#10335a','#28eee4','#ff9367',({ink,light,sun}) => <>
    <path fill={light} d="M0 92Q172 4 252 22T505 15V-20H0Z" opacity=".53"/>
    <circle cx="283" cy="38" r="31" fill={sun}/>
    <path fill="#4872ab" d="M0 98L111 62 131 71 165 47 193 68 234 43 277 76 329 42 422 78 480 45V100Z"/>
    <path fill="#183654" d="M0 96L137 71 191 87 220 75 266 90 335 65 388 71 458 39 480 97Z"/>
    <path fill="#102b44" d="M185 46L238 32 281 46 257 56 248 72 225 60 207 62Z"/>
    <path fill={light} d="M185 46L238 32 281 46 233 51Z"/>
    <path fill="#9ddacf" d="M204 43L231 11 258 41 230 46Z"/>
    <path fill={ink} d="M231 11L230 46 258 41 246 34Z"/>
    <path stroke="#d3fdff" fill="none" d="M223 54V76M228 59V86M232 63V74M84 35h80m149 22h49m-36-36h67"/>
    <path fill="#edfcff" d="M174 27l10-5 9 5-8-2Zm118 9 6-4 7 4-7-2Z"/>
  </>],
  claude: ['#4a211e','#f2704b','#ffd198',({light}) => <>
    {repeat(12,i=><path stroke="#ffac7c" opacity=".28" strokeWidth="2" d={'M'+(102+(i*29)%102)+' '+(6+8*i)+'h'+(9+i*3)+'m116 0h'+(30+7*(i%4))}/>)}
    <rect x="190" y="10" width="105" height="76" rx="7" fill="#241719" stroke="#ffa275" strokeWidth="1.6"/>
    <path stroke="#b96a53" d="M190 25H295"/>
    {repeat(3,i=><circle cx={200+i*7} cy="18" r="1.8" fill="#ffad84"/>)}
    <path fill={light} d="M207 46H213V38H262V46H268V59H262V67H256V61H250V67H244V61H230V67H224V61H218V67H212V59H207Z"/>
    <path fill="#351c1a" d="M219 46h4v8h-4zm31 0h4v8h-4z"/>
    <path stroke="#ffd7aa" strokeWidth="3" fill="none" d="M274 49l6 6-6 6m3 6h9"/>
    {repeat(12,i=><path transform={'translate(330 46) rotate('+i*30+')'} stroke="#ff915e" strokeWidth="4.5" d="M4 0H24"/>)}
  </>],
  'claude-desktop': ['#83362f','#f6a775','#ffdfaf',({ink,sun}) => <>
    <path d="M100 100V56a108 108 0 01216 0v44" fill="#e98857"/>
    <path d="M131 100V60a78 78 0 01156 0v40" fill={sun}/>
    <circle cx="220" cy="37" r="19" fill="#fff1cd"/>
    <path fill="#ce6544" d="M80 85Q160 15 226 64T390 30V98H80Z"/>
    <path fill={ink} d="M69 96Q209 81 252 57T433 63V96Z"/>
    <path fill="#4d2527" fillRule="evenodd" d="M265 95V21H408V95ZM284 95V59a18 18 0 0136 0V95ZM336 95V59a18 18 0 0136 0V95Z"/>
    <path fill="none" stroke="#ffbd90" strokeWidth="2" d="M301 26l4 6 6-8m7-7 5 5 5-6"/>
  </>],
  codex: ['#061b56','#4495ff','#72ffff',({light}) => <>
    <g stroke="#619afe" strokeWidth=".7" opacity=".43">
      {repeat(15,i=><path d={'M'+i*33+' 0l-170 96m0-96 170 96'}/>)}
    </g>
    {[55,34,13].map((y,i)=><g key={y} transform={'translate(246 '+y+')'}>
      <path d="M-72 13L0 -11 72 13V21L0 45 -72 21Z" fill={['#184ec9','#278cf7','#8ceaff'][i]} opacity=".76"/>
      <path fill={light} stroke="#bff9ff" d="M-72 13L0 -11 72 13 0 37Z"/>
      <path fill="#102b82" opacity=".62" d="M0 37L72 13V21L0 45Z"/>
    </g>)}
    <path d="M231 18L213 24 232 31M252 30H274" stroke="white" strokeWidth="4" fill="none" strokeLinejoin="round"/>
    <path stroke="#7cfaff" strokeWidth="1.6" d="M139 23l19 7v38l53 18m140-65-18 7v37l-47 16" fill="none"/>
    <g fill="#b7faff"><circle cx="139" cy="23" r="3"/><circle cx="351" cy="21" r="3"/></g>
  </>],
  gemini: ['#26175a','#449aff','#fa84cc',({sun,light}) => <>
    <ellipse cx="245" cy="54" rx="163" ry="41" fill={sun} opacity=".36"/>
    {sky(48)}
    <g fill="none" stroke="#f4c6ff" opacity=".72">
      <ellipse cx="245" cy="47" rx="140" ry="28" transform="rotate(-12 245 47)"/>
      <ellipse cx="245" cy="47" rx="101" ry="38" transform="rotate(17 245 47)"/>
    </g>
    <path fill={light} stroke="#d5efff" d="M226 2Q229 44 274 49Q230 53 226 94Q222 53 179 49Q222 45 226 2Z"/>
    <path fill="#ffe2fc" d="M290 14Q292 34 313 37Q292 39 290 60Q287 39 267 37Q287 34 290 14M158 16l3 8 8 2-8 3-3 8-2-8-8-3 8-2Z"/>
    <circle cx="322" cy="73" r="5" fill="#6feaff"/>
  </>],
  opencode: ['#121720','#8491a8','#f7f8fd',() => <>
    <g fill="none" stroke="#d7deed">{repeat(12,i=><path strokeWidth={i%3===0?2:1} opacity={.3+i*.045}
      transform={'translate(250 49) scale('+Math.pow(.84,i)+')'} d="M-178-80H178V80H-178Z"/>)}</g>
    <path d="M30 0L251 49 30 96M450 0L251 49 450 96" stroke="#778aa6" fill="none"/>
    <path fill="#eeeef0" fillRule="evenodd" d="M223 20H279V78H223ZM235 32V66H267V32Z"/>
    <path fill="#111722" d="M235 32H267V66H235Z"/>
    <path fill="#99a2af" d="M235 32H267V44H235Z"/>
  </>],
  pi: ['#242655','#f57373','#ffd078',({sun}) => <>
    <path fill={sun} d="M0 0H480V96H0Z" opacity=".73"/>
    <g shapeRendering="crispEdges">
      <path fill="#ffdb81" d="M232 15H259V20H267V27H272V52H267V59H259V64H232V59H225V52H219V27H225V20H232Z"/>
      <path fill="#fbb18c" d="M120 26h36v-5h14v5h30v4h-80zm158 9h34v-6h18v6h16v4h-68z"/>
      <path fill="#45688f" d="M0 47h90V35h48v-7h15v7h17v8h14v7h12v8h17v6h53v-8h23V45h17v-9h11V25h16V15h20V6h22V0H480V96H0Z"/>
      <path fill="#133659" d="M0 27h71v9h29v10h34v9h33v7h32v8h80V60h39V48h20v-8h27v-9h42V23H480V96H0Z"/>
      <path fill="#4dbacf" d="M183 70h115v5h-44v4h-29v7h52v5h29v5H165v-5h27v-5h20v-5h19v-5h-48Z"/>
      <path fill="#ffd283" d="M223 70h39v3h-39zm12 6h12v3h-12zm-18 9h19v3h-19z"/>
      {[119,142,162,301,321,350,362].map((x,i)=><path key={x} transform={'translate('+x+' '+(48+i%3*7)+')'} fill="#101e39" d="M-3-22H3V-12H8V-2H13V8H4V45H-4V8H-13V-2H-8V-12H-3Z"/>)}
    </g>
  </>],
  hermes: ['#142937','#54a6a4','#ffca79',({ink,sun}) => <>
    <circle cx="245" cy="49" r="43" fill={sun} opacity=".82"/>
    <circle cx="245" cy="49" r="38" stroke="#272d37" fill="none"/>
    {[109,149,326,366].map(x=><g key={x} transform={'translate('+x+' 0)'} fill={ink}>
      <path d="M-4 14H29V20H-4ZM0 22H25V28H0ZM3 30H22L25 86H0ZM-4 88H30V96H-4Z"/>
      <path stroke="#edca84" d="M8 31L6 86M13 31V86M18 31L20 86"/>
    </g>)}
    <g stroke="#794c32" strokeWidth=".8">
      <path fill="#fbe3a3" d="M210 52C222 23 263 25 269 47L281 55 258 54 254 72 241 77 236 54 208 59Z"/>
      <path fill="#283b3d" d="M205 16Q250 23 246 48L219 44 210 37 230 39Q209 32 205 16Z"/>
      <path d="M214 23L244 44M216 34L240 43" stroke="#e6c277"/>
    </g>
    <path stroke="#ecbd77" strokeWidth="1.4" d="M61 10H182M308 10H434M112 6H173M312 6H392" />
  </>],
  grokbuild: ['#080b13','#8294b6','#f8faff',({sun}) => <>
    {sky(76)}
    <circle cx="248" cy="48" r="83" fill={sun}/>
    <circle cx="248" cy="48" r="34" fill="#080a12" stroke="#fff" strokeWidth="2"/>
    <path d="M49 78L205 49Q223 44 235 33L251 18 217 61ZM440 14L294 46Q271 50 251 74L277 33Z" fill="white"/>
    <ellipse transform="rotate(-10 248 48)" cx="248" cy="48" rx="128" ry="13" fill="none" stroke="#e7efff"/>
    <path d="M181 102L311-7" stroke="#eef7ff" strokeWidth="4"/>
    <path d="M176 102L306-7" stroke="#596e96" strokeWidth="1"/>
  </>],
  openclaw: ['#421729','#ff5048','#ffd689',({light}) => <>
    <g fill="none" stroke="#ff755e" opacity=".45">{repeat(5,i=><path transform={'translate(243 46) scale('+(1+i*.45)+')'} d="M-46-28H46L64 0 46 28H-46L-64 0Z"/>)}</g>
    {[1,-1].map(k=><g key={k} transform={'translate(242 44) scale('+k+' 1)'}>
      <path fill={light} d="M15 30L46 15 38 3 51-24 83-37 70-13 93-18 80 8 58 15 40 37Z"/>
      <path fill="#ffb184" d="M40 4L51-24 83-37 63-21Z"/>
      <path fill="#cb3338" d="M43 14L80 8 58 15 40 37Z"/>
      <path stroke="#f89c65" strokeWidth="2" fill="none" d="M4-16L16-32 35-35"/>
    </g>)}
    <path d="M212 48L226 28 258 28 272 48 252 78H232Z" fill="#ec4b43"/>
    <path d="M213 48H271L252 78H232Z" fill="#ac2c35"/>
    <circle cx="232" cy="40" r="4" fill="#fff6e3"/><circle cx="252" cy="40" r="4" fill="#fff6e3"/>
  </>],
  mcode: ['#400e34','#fa1f61','#ffb459',({light}) => <>
    <path d="M0 48H480" stroke="#ffcbb1" opacity=".5"/>
    {repeat(57,i=>{
      const h = (3+Math.abs(Math.sin(i*.79)+Math.sin(i*.235)*1.7)*14)*(.9+.2*Math.cos(i*.23));
      return <rect x={44+7*i} y={48-h} rx="2.4" width="4.8" height={2*h} fill={i%6===0?'#ffd190':light}/>;
    })}
    {repeat(6,i=><path d={'M85 '+(13+i*14)+'h300'} stroke="#410f24" opacity=".4"/>)}
  </>],
  kimi: ['#101945','#3d69ff','#d0f3ff',({light,sun}) => <>
    <path fill="#102987" d="M0 96L104 17 158 52 238 15 339 42 458 0 480 96Z"/>
    {sky(64,'#d4eeff')}
    <circle cx="255" cy="48" r="76" fill={sun} opacity=".52"/>
    <path fill="#e3f6ff" d="M263 8A41 41 0 10296 64A38 38 0 01263 8Z"/>
    <path fill={light} d="M0 96Q176 14 258 83Q344 48 480 96Z"/>
    <path fill="#0a1643" d="M0 95Q135 19 225 77T480 49V96Z"/>
    <path fill="#f7fcff" d="M278 26L281 34 289 37 281 39 278 47 276 39 268 37 276 34Z"/>
    <path stroke="#86daff" strokeLinecap="round" d="M306 17l38-12M164 47l22-9M148 37l13-4"/>
  </>],
  dsh: ['#0a2757','#258fff','#79eaff',({light,sun}) => <>
    <path fill={sun} opacity=".58" d="M0 0H480V96H0Z"/>
    <path fill="#8eeaff" opacity=".26" d="M117 0H186L242 96H209ZM243 0H269L304 96ZM277 0H292L345 96Z"/>
    <path fill={light} stroke="#7df6ff" d="M139 52Q158 14 225 28Q278 43 308 36Q330 32 333 9Q350 9 353 27Q370 16 390 22Q375 44 346 43Q277 100 191 77Q149 74 139 52Z"/>
    <path fill="#b3eeff" d="M139 52Q167 86 281 65Q185 105 139 52Z"/>
    <path fill="#1e50b9" d="M228 54Q250 61 281 85Q237 89 216 66Z"/>
    <circle cx="181" cy="47" r="3" fill="#071d43"/>
    {repeat(12,i=><circle cx={100+i*19%60} cy={12+i*i*7%67} r={1+i%4} stroke="#7fefff" fill="none"/>)}
  </>],
  omp: ['#21123a','#9b39ef','#fabafa',({light,sun}) => <>
    <circle cx="240" cy="45" r="93" fill={sun} opacity=".45"/>
    <g stroke="#dd83ff" fill="none" opacity=".65">
      {repeat(7,i=><path d={'M61 '+(60+i*i)+'H423'}/>)}
      {repeat(13,i=><path d={'M240 59L'+(31+i*35)+' 96'}/>)}
    </g>
    <g stroke="#e5baff" strokeWidth="1.2">
      {[176,218,260,302].map((x,i)=><g key={x} transform={'translate('+x+' '+(i===1||i===2?4:25)+')'}>
        <path d="M0 0L25 25 1 70-21 23Z" fill={light}/>
        <path d="M0 0L3 29-21 23Z" fill="#ffc9fc"/>
        <path d="M3 29L25 25 1 70Z" fill="#3e126a"/>
      </g>)}
    </g>
  </>],
  copilot: ['#193041','#6fdccc','#dff8ff',({light}) => <>
    {repeat(10,i=><g transform={'translate(240 48) scale('+(i<5?1:-1)+' 1) translate(0 '+(i%5*12-24)+')'} fill="none" stroke="#78e8cb" opacity=".75">
      <path d={'M45 0H'+(70+i%5*12)+'l12 '+(i%2?9:-9)+'h88'}/><circle cx={82+i%5*12} cy={i%2?9:-9} r="2.8"/>
    </g>)}
    <rect x="179" y="31" width="122" height="36" rx="11" fill={light}/>
    <rect x="193" y="14" width="94" height="68" rx="27" fill="#ccf4f2"/>
    <rect x="201" y="24" width="78" height="38" rx="16" fill="#1b2b44"/>
    <path d="M225 41v7m30-7v7" stroke="#7affc5" strokeLinecap="round" strokeWidth="8"/>
    <path d="M222 14l8-8h20l8 8" stroke="#97fff9" strokeWidth="4" fill="none"/>
  </>],
  'copilot-vscode': ['#092756','#1269e4','#66d8ff',({light}) => <>
    <g stroke="#78c5ff" opacity=".32" fill="none">
      {repeat(32,i=><path d={'M'+i*16+' 0v96'}/>)}{repeat(6,i=><path d={'M0 '+i*16+'H480'}/>)}
      <circle cx="240" cy="48" r="41"/><circle cx="240" cy="48" r="62"/>
    </g>
    <path fill={light} d="M191 30L205 21 262 65V10L284 21V76L262 86Z"/>
    <path fill="#64dfff" d="M191 65L205 75 262 31V10Z"/>
    <path fill="#2593f8" d="M262 10L284 21V76L262 86Z"/>
    <path stroke="#cbeaff" strokeWidth="2" fill="none" d="M180 16h-13v64h13M302 16h13v64h-13"/>
  </>],
  workbuddy: ['#0b5163','#57dfc5','#fcda91',({sun,ink}) => <>
    <circle cx="271" cy="36" r="27" fill={sun}/>
    <path fill="#20a7a4" d="M68 67L122 42V21H136V40H151V30H162V18L170 7 179 18V44H190V35H204V67H303V24H315V12H333V55H343V31H380V72H68Z"/>
    <path fill={ink} d="M50 79Q139 55 201 66Q222 24 250 24Q279 24 301 66Q341 54 416 80V96H50Z"/>
    <path fill="#5de4c3" d="M215 80Q250 4 287 80Z"/>
    <path fill="none" stroke="#ffdeb3" strokeWidth="2.5" d="M95 68H199Q251-30 300 68H391"/>
    <path stroke="#8ceacb" d="M128 80h95m48 3h81m-139 6h63M238 79h30" />
  </>],
  'workbuddy-global': ['#0a3540','#0ac894','#92f5da',({light}) => <>
    {sky(35)}
    <circle cx="244" cy="63" r="54" fill={light}/>
    <g stroke="#a4f5d2" fill="none" opacity=".92">
      {repeat(3,i=><ellipse cx="244" cy="63" rx={11+i*15} ry="54"/>)}
      <path d="M194 44Q244 22 294 44M190 63Q244 49 298 63M193 80Q244 90 295 80"/>
      <path stroke="#f6e385" strokeWidth="1.6" d="M121 79Q166-41 244 35Q312 95 358 25M148 19Q222 93 326 24"/>
    </g>
    {[[122,78],[148,19],[244,35],[326,24],[358,25]].map(([x,y])=><circle key={x} cx={x} cy={y} r="4.2" fill="#fcf4af"/>)}
  </>],
  codebuddy: ['#093368','#3499fc','#acfbff',({light}) => <>
    <g stroke="#9edbff" strokeWidth="2" transform="rotate(-12 240 48)">
      {repeat(8,i=><path opacity={.28+i*.08} d={'M'+(57+i%4*26)+' '+(10+i*11)+'h'+(82-i%3*25)}/>)}
    </g>
    <path fill="#cdf8ff" d="M165 44L327 10 242 82 228 58Z"/>
    <path fill={light} d="M165 44L327 10 226 48Z"/>
    <path fill="#1e5ea7" d="M226 48L327 10 237 58 217 86Z"/>
    <path fill="#64abff" d="M217 86L237 58 253 69Z"/>
    <path fill="white" d="M237 58L327 10 269 84Z"/>
    <path d="M299 82H360M322 66H394M149 13h67" stroke="#96caff" strokeDasharray="21 4"/>
  </>],
  zcode: ['#211042','#7344fe','#ff5ae1',({light}) => <>
    {repeat(9,i=><path transform={'translate('+(67+i*48)+' 0)'} d="M0 96L80 0H95L23 96Z" fill={i%2?'#512b99':'#341665'} opacity=".8"/>)}
    <path d="M73 66H178L223 9H316L254 67H348L337 85H178L241 30H210L160 91H73Z" fill={light} opacity=".67"/>
    <path d="M107 60H177L211 19H288L218 78H286L317 41H391" fill="none" stroke="#fc74ed" strokeWidth="8"/>
    <path d="M107 60H177L211 19H288L218 78H286L317 41H391" fill="none" stroke="#fceeff" strokeWidth="2.5"/>
  </>],
  'qoder-desktop': ['#074942','#12cc84','#baf4b8',({ink,light,sun}) => <>
    <path fill={ink} d="M0 0H480V96H0Z"/>
    <circle cx="251" cy="48" r="89" fill={sun}/>
    {repeat(6,i=><path d={`M${112+i*19} 96L${170+i*30} 0M${368-i*19} 96L${310-i*30} 0`} stroke="#dbffc2" opacity=".36"/>)}
    <rect x="183" y="14" width="114" height="68" rx="9" fill="#093734" stroke={light} strokeWidth="3"/>
    <path d="M202 31h25v34h-25zM238 31h38v8h-38zM238 46h38v19h-38z" fill={light}/>
  </>],
  'qoder-desktop-cn': ['#103738','#159869','#ffe684',({ink,light}) => <>
    <path fill={ink} d="M0 0H480V96H0Z"/>
    <circle cx="267" cy="36" r="24" fill="#ffe684"/>
    {repeat(9,i=><path d={`M${138+i*11} 93Q${224+i*4} ${4+i*5} ${361-i*7} 86`} fill="none" stroke={light} strokeWidth="2.5"/>)}
    <path d="M115 83h248m-190 6h142M192 48v35m94-32v32" stroke="#a2f7bc" strokeWidth="2"/>
  </>],
  qoder: ['#063b28','#16da79','#eaff89',({light}) => <>
    {repeat(10,i=><g transform={'translate(241 48) rotate('+(i*8-30)+') scale('+Math.pow(.82,i)+')'}>
      <rect x="-107" y="-79" width="214" height="158" fill="#072f28" rx="22" stroke={light} strokeWidth="6"/>
    </g>)}
    <path d="M237 36L252 48 237 60" stroke="#eaff89" strokeWidth="4.5" fill="none"/>
  </>],
  'qoder-cn': ['#18483a','#34a777','#ff9c6b',({ink}) => <>
    <path fill="#82cca4" d="M0 0H480V96H0Z"/>
    <circle cx="222" cy="31" r="19" fill="#ff9661"/>
    <path fill="#519e84" d="M47 76Q98 9 126 25T186 61Q206 44 238 49T287 11Q298 4 329 47T395 20L437 96H47Z"/>
    <path fill="#2f7c63" d="M84 96Q149 59 167 64Q181 19 193 45T226 74Q264 52 282 32T351 63Q368 26 440 74V96Z"/>
    <path fill={ink} d="M0 96L93 58Q117 15 142 45T196 79Q233 70 252 96Q300 72 317 22T366 57Q401 48 480 87V96Z"/>
    <path stroke="#caf5d2" strokeWidth="2" opacity=".82" d="M111 65h87m37 7h83M262 51h110m-157 34h56"/>
    <path d="M241 29l6 3 5-4m-1-7 6 2 6-4m2 9 4 1 4-4" stroke="#10312c" strokeWidth="1.8" fill="none"/>
  </>],
};

export const AgentPoster = memo(function AgentPoster({id}: {id: AgentId}) {
  const key = useId();
  const [base, mid, bright, plate] = art[id];
  const fill = (name:string) => 'url(#' + key + name + ')';
  return <svg className="agent-row-art" data-agent-art={id} aria-hidden="true" viewBox="0 0 480 96" preserveAspectRatio="xMidYMid slice">
    <defs>
      <linearGradient id={key+'ink'} x2=".9" y2=".5">
        <stop stopColor={base}/><stop offset="1" stopColor={mid}/>
      </linearGradient>
      <linearGradient id={key+'light'} x1=".2" y1="1" x2=".8" y2=".08">
        <stop stopColor={mid}/><stop offset="1" stopColor={bright}/>
      </linearGradient>
      <radialGradient id={key+'sun'}>
        <stop stopColor={bright}/><stop offset=".68" stopColor={mid}/><stop offset="1" stopColor={base} stopOpacity="0"/>
      </radialGradient>
    </defs>
    <path fill={base} d="M0 0H480V96H0Z"/>
    {plate({ink:fill('ink'),light:fill('light'),sun:fill('sun')})}
  </svg>;
});
