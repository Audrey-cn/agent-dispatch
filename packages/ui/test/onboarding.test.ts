import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { Routes, Slot, Upstream } from '../src/api/client';
import WelcomeModal from '../src/components/WelcomeModal';
import { I18nContext } from '../src/i18n';
import { afterGuideForm, initialGuide, modelProgress, saveGuide, type GuidePath } from '../src/onboarding';

const provider = {id:'one', enabled:true, baseUrl:'https://example.invalid', hasApiKey:true} as Upstream;
const slot = {slotId:'writer', displayName:'Writer', targets:[{upstreamId:'one', model:'model-a'}]} as Slot;
const routes = {version:1, defaultSlotId:'writer', slots:[slot]} as Routes;
const storage = () => {
  const values = new Map<string,string>();
  return {getItem:(key:string) => values.get(key) ?? null, setItem:(key:string,v:string)=>values.set(key,v),
    removeItem:(key:string)=>values.delete(key)};
};

it('keeps a first visit distinct from skipped and legacy installations', () => {
  const db = storage();
  expect(initialGuide(db)).toMatchObject({mode:'modal',path:'welcome',fresh:true});
  db.setItem('dispatch-welcome-seen','1');
  expect(initialGuide(db).mode).toBe('hidden');
  db.setItem('dispatch-setup-path','not-an-action');
  expect(initialGuide(db).mode).toBe('hidden');
});

it.each(['welcome','models','import'] as GuidePath[])('resumes %s without auto-opening or retaining form inputs', path => {
  const db = storage();
  saveGuide(db,path);
  expect(initialGuide(db)).toEqual({mode:'minimized',path,fresh:false});
  saveGuide(db,null);
  expect(initialGuide(db).mode).toBe('hidden');
});

it('finishes with one configured slot, without requiring a client or a test request', () => {
  expect(modelProgress([],routes).step).toBe('provider');
  expect(modelProgress([provider],{...routes,slots:[]}).step).toBe('slot');
  expect(modelProgress([provider],routes)).toMatchObject({step:'ready',slot});
  expect(modelProgress([{...provider,baseUrl:'http://localhost:8080',hasApiKey:false,allowUnauthenticated:true}],routes).step).toBe('ready');
});


it.each([{enabled:false},{repair:[]},{repair:['apiKey']},{hasApiKey:false},{hasApiKey:false,allowUnauthenticated:true},{baseUrl:''},{baseUrl:'bad'}])('does not count an unavailable provider %#', patch => {
  expect(modelProgress([{...provider,...patch}],routes).step).toBe('repair');
});
it('does not promote a dangling, empty or incomplete model into a usable gateway slot', () => {
  const check=(patch:Partial<Slot>)=>modelProgress([provider],{...routes,slots:[{...slot,...patch}]});
  expect(check({targets:[{upstreamId:'gone',model:'x'}]}).step).toBe('slot');
  expect(check({targets:[{upstreamId:'one',model:' '}]}).step).toBe('slot');
  expect(check({kind:'orchestrator'}).step).toBe('ready');
  expect(modelProgress([{...provider,apiKeyCount:2}],routes).step).toBe('ready');
});

it.each(['zh','en'] as const)('renders independent choices, a recoverable pause and optional next steps (%s)', lang => {
  const action=vi.fn();
  const html=(mode:'modal'|'minimized'|'ready', path:GuidePath='models')=>renderToStaticMarkup(h(I18nContext.Provider,
    {value:lang},h(WelcomeModal,{guide:{mode,path,fresh:false},progress:modelProgress([provider],routes),setLang:vi.fn(),action})));
  for(const item of ['models','import','later','lang']) expect(html('modal')).toContain('data-guide="'+item+'"');
  expect(html('modal')).not.toContain('data-guide="dispatch"');
  expect(html('modal')).toContain(lang==='zh'?'恢复原配置':'restores the original settings');
  expect(html('minimized','models')).toContain('data-path="models"');
  for(const item of ['resume','skip']) expect(html('minimized')).toContain('data-guide="'+item+'"');
  for(const item of ['test','api','clients','finish']) expect(html('ready')).toContain('data-guide="'+item+'"');
  expect(html('ready')).not.toMatch(/已验证|3\/3|verified/i);
  expect(html('ready')).not.toContain('data-guide="return-dispatch"');
  expect(action).not.toHaveBeenCalled();
});


it('continues only an active form and preserves the setup path', () => {
  const form = {mode:'provider', path:'models', fresh:false} as const;
  const paused = afterGuideForm(form,false);
  expect(paused).toEqual({...form,mode:'minimized'});
  expect(afterGuideForm(paused,true)).toBe(paused);
  expect(afterGuideForm(form,true)).toEqual({...form,mode:'advance'});
  expect(afterGuideForm({...form,path:'import',mode:'import'},false).path).toBe('import');
  expect(afterGuideForm({...form,path:'import',mode:'import'},true).path).toBe('models');
});

it('keeps the model and import entries available without a desktop bridge', () => {
  const html=renderToStaticMarkup(h(WelcomeModal,{
    guide:{mode:'modal',path:'welcome',fresh:false}, action:vi.fn(),
    setLang:vi.fn(), progress:{step:'provider'},
  }));
  expect(html).toContain('data-guide="models"');
  expect(html).toContain('data-guide="import"');
  expect(html).not.toContain('data-guide="dispatch"');
});
