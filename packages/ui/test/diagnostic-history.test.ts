import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { healthKey, readHealthHistory, rememberHealth } from '../src/diagnostic-history';
import type { GlobalDiagnosticsReport } from '../src/api/client';
import DiagnosticsModal from '../src/components/DiagnosticsModal';
import { I18nContext } from '../src/i18n';

const gateway = 'http://127.0.0.1:12345';
const key = healthKey(gateway);
const report: GlobalDiagnosticsReport = {
  checkedAt:'2026-12-17T10:00:00.000Z',durationMs:425,deepProbe:true,summary:{ok:0,warnings:1,errors:0},
  items:[{id:'private-id',category:'network',severity:'warn',titleZh:'本地路径',titleEn:'local path',
    detailZh:'密钥提示', detailEn:'sensitive',network:{id:'private',name:'secret',revision:'rev',networkMode:'direct'}}],
};
const store = new Map<string,string>();
beforeEach(()=>{
  store.clear();
  vi.stubGlobal('localStorage',{getItem:(k:string)=>store.get(k),setItem:(k:string,v:string)=>store.set(k,v)});
});
afterEach(()=>{vi.unstubAllGlobals()});

it('remembers consent and counts per origin but never details, credentials or actions',()=>{
  expect(healthKey(gateway+'/?token=private')).toBe(key);
  expect(readHealthHistory(key)).toBeNull();
  rememberHealth(key);
  expect(readHealthHistory(key)).toEqual({});
  rememberHealth(key,report);
  expect(readHealthHistory(key)?.last).toEqual({checkedAt:report.checkedAt,durationMs:425,summary:report.summary});
  expect(readHealthHistory(healthKey('http://127.0.0.1:54321'))).toBeNull();
  expect(Object.keys(JSON.parse(store.get(key)!)).sort()).toEqual(['at','confirmed','durationMs','errors','ok','warnings']);
  expect(store.get(key)).not.toMatch(/secret|private|sensitive|密钥|rev|本地路径/);
});

it('tolerates unavailable storage, malformed data and invalid counters',()=>{
  store.set(key,'not json');
  expect(readHealthHistory(key)).toBeNull();
  store.set(key,JSON.stringify({confirmed:true,at:1,durationMs:10,ok:2,errors:-1,warnings:0}));
  expect(readHealthHistory(key)).toEqual({});
  vi.stubGlobal('localStorage',undefined);
  expect(readHealthHistory(key)).toBeNull();
  expect(()=>rememberHealth(key,report)).not.toThrow();
});

it.each(['zh','en'] as const)('shows a single cost notice, then a read-only summary after reload (%s)', value=>{
  const noop = vi.fn();
  const render = (open=true)=>renderToStaticMarkup(h(I18nContext.Provider,{value},h(DiagnosticsModal,{
    open,gateway,providers:[],records:[],onRun:noop,onClose:noop,onAction:noop,onNetwork:noop,
  })));
  expect(render(false)).toBe('');
  const first = render();
  expect(first).toContain('data-diagnostic-start');
  expect(first).toContain(value==='zh'?'少量额度':'charges');
  expect(first).not.toMatch(/checkbox|data-diagnostic-rescan/);
  expect(store.size).toBe(0);
  rememberHealth(key,report);
  const saved = render();
  expect(saved).toContain('data-diagnostic-summary');
  expect(saved).toContain('data-diagnostic-rescan');
  expect(saved).toContain(report.checkedAt);
  expect(saved).not.toMatch(/checkbox|data-diagnostic-start|sensitive|private-id/);
  expect(noop).not.toHaveBeenCalled();
});
