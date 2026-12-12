import {createElement as h} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect, it} from 'vitest';
import type {DispatchQuality, DispatchRoute} from '../src/api/client';
import {advise, combine, poolOf, referenceCost} from '../src/dispatch-advice';
import {QualityTable} from '../src/components/DispatchQualityPanel';
import {ReviewTerms,ResearchProgress} from '../src/components/Research';
import {I18nContext} from '../src/i18n';

const a: DispatchRoute = {id:'slot1',poolId:'one',provider:'Duplicate',slot:'slot-a',model:'A',inputPrice:2,outputPrice:5};
const b: DispatchRoute = {...a,id:'slot2',slot:'slot-b',model:'B',inputPrice:1,outputPrice:1};
const c: DispatchRoute = {...a,id:'slot3',poolId:'two',slot:'slot-c',inputPrice:0,outputPrice:0};
const row = (r:DispatchRoute,patch:Partial<DispatchQuality>={}): DispatchQuality => ({
  routeId:r.id,executor:'api',kind:'review',accepted:5,rejected:0,failed:0,review:0,uncertain:0,...patch,
});
const rank = (rows:DispatchQuality[]) => advise([a,b,c],rows,[poolOf(a)],'review','api','quality',200).best;

it('requires explicit supplier scope, never combines duplicate display names or retries outside it',()=>{
  const list = [a,b,c];
  expect(advise(list,[],[],'prompt','api','cost',4).best).toBeUndefined();
  expect(advise(list,[],[poolOf(a)],'prompt','api','cost',4).best?.route.id).toBe(b.id);
  expect(advise(list,[],[poolOf(a),poolOf(c)],'prompt','api','cost',4).best?.route.id).toBe(c.id);
  expect(poolOf({...a,poolId:undefined})).not.toEqual(poolOf({...b,poolId:undefined}));
  for(const blocked of ['unavailable','budget','exhausted'] as const) {
    expect(advise([{...a,blocked},c],[row(a)],[poolOf(a)],'prompt','api','cost',4).available).toBe(0);
  }
});

it('requires both prices and never converts an unknown price into a zero',()=>{
  expect(referenceCost(a,4000)).toBeCloseTo(0.00712,9);
  expect(referenceCost(c,4000)).toBe(0);
  for (const inputPrice of [undefined, NaN, -1, Infinity]) expect(referenceCost({...a,inputPrice},8)).toBeUndefined();
  expect(advise([{...a,outputPrice:undefined}],[],[poolOf(a)],'prompt','api','cost',4).best).toBeUndefined();
});

it('separates executors, kinds and providers, withholding weak or all-failed evidence',()=>{
  expect(rank([row(a,{accepted:4,review:99,uncertain:30}),row(a,{executor:'claude'}),
    row(a,{kind:'prompt'}),row(c),row(b,{accepted:0,failed:9}),row(b,{routeId:''})])).toBeUndefined();
  expect(rank([row(a,{accepted:4,rejected:1,uncertain:9,review:10}),row(b,{failed:2})])?.score).toBe(.8);
  expect(rank([row(a,{accepted:4,rejected:1}),row(b,{failed:1})])?.route).toBe(b);
  expect(rank([row(a),row(b)])?.route).toBe(b);
});

it('counts human decisions separately and displays only aggregate evidence and current labels',()=>{
  const rows=[row(a,{accepted:2,failed:1,review:2}),row(b,{routeId:'',accepted:1,rejected:1,uncertain:1})];
  expect(combine(rows)).toEqual({accepted:3,failed:1,review:2,rejected:1,uncertain:1});
  const view=renderToStaticMarkup(h(I18nContext.Provider,{value:'zh'},h(QualityTable,{rows,routes:[a,b]})));
  expect(view).toContain('3 / 4');
  expect(view).toContain('已移除或变更');
  expect(view).not.toContain('slot-b');
  expect(view).not.toContain('slot1');
});

it('distinguishes opt-in review study from gateway delivery and uses its own rate label',()=>{
  const markup=renderToStaticMarkup(h(I18nContext.Provider,{value:'zh'},h(ReviewTerms),
    h(ResearchProgress,{review:true,status:{enabled:true,state:'collecting',sampleSize:22,localRate:'suppressed'},
      busy:false,refresh:()=>{},save:()=>{}})));
  expect(markup).toContain('不自动上传');
  expect(markup).toContain('人工通过率');
  expect(markup).not.toContain('一次完成率');
  expect(markup).toContain('比例已隐藏');
});
