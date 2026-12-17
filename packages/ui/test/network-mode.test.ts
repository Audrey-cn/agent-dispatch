import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { DispatchAdminClient, type Upstream } from '../src/api/client';
import { DiagnosticNetworkControl } from '../src/components/DiagnosticsModal';
import UpstreamsVault from '../src/components/UpstreamsVault';
import { I18nContext } from '../src/i18n';

const row={id:'mi', name:'MiMo', networkMode:'auto' as const,revision:'initial'};
const recommendation={kind:'apply_network_mode' as const, upstreamId:'mi',networkMode:'direct' as const,
  labelZh:'一键切直连',labelEn:'Use direct'};

it.each([true,false])('keeps healthy rows editable and recommendations scoped to the named provider (%s)', zh => {
  const props={row,zh,busy:false,disabled:false,change:vi.fn()};
  const select=renderToStaticMarkup(h(DiagnosticNetworkControl, props));
  expect(select).toContain('data-diagnostic-network="mi"');
  expect(select).toContain('value="auto" selected=""');
  expect(select).toContain('value="direct"');
  const suggested=renderToStaticMarkup(h(DiagnosticNetworkControl,{...props,action:recommendation}));
  expect(suggested).toContain('data-diagnostic-suggestion="mi"');
  expect(suggested).toContain('MiMo · '+(zh?'一键切直连':'Use direct'));
  const wrong=renderToStaticMarkup(h(DiagnosticNetworkControl,{...props,action:{...recommendation,upstreamId:'other'}}));
  expect(wrong).toBe(select);
  const busy=renderToStaticMarkup(h(DiagnosticNetworkControl,{...props,action:recommendation,busy:true}));
  expect(busy).not.toMatch(/button|select/);
  expect(props.change).not.toHaveBeenCalled();
});

it('sends only a network patch and rejects a mismatched result or a missing revision', async () => {
  const api=new DispatchAdminClient({baseUrl:'http://127.0.0.1:1',adminToken:'local'});
  const provider={...row,networkMode:'direct' as const,apiKey:'secret',removeRevision:'next'};
  const request=vi.spyOn(globalThis,'fetch');
  try{
    for(const result of [provider,{...provider,networkMode:'auto'},{...provider,removeRevision:undefined},{...provider,id:'other'}]){
      request.mockResolvedValueOnce(Response.json({version:1,upstreams:[result]}));
      const save=api.saveNetworkModes([provider]);
      if(result===provider) expect((await save).upstreams).toHaveLength(1);
      else await expect(save).rejects.toThrow('409');
      expect(request).toHaveBeenLastCalledWith('http://127.0.0.1:1/admin/upstreams/network-mode',
        expect.objectContaining({method:'POST',body:JSON.stringify({changes:[{id:'mi',revision:'initial',networkMode:'direct'}]})}));
    }
  }finally{request.mockRestore()}
});

it.each(['zh','en'] as const)('puts key and circuit notices in the provider details outside fixed-size action buttons (%s)',value=>{
  const provider={id:'mi',name:'MiMo',enabled:true,protocol:'openai',baseUrl:'https://example.invalid',removeRevision:'revision'} as Upstream;
  const noop=vi.fn();
  const html=renderToStaticMarkup(h(I18nContext.Provider,{value},h(UpstreamsVault,{
    startAdding:false,onAddingStarted:noop,save:noop,saveNetwork:noop,sidecars:{},fetchModels:noop,
    routes:{version:1,slots:[],defaultSlotId:''},upstreams:[provider],
    keyAlerts:[{upstreamId:'mi',keyIndex:0,keyMasked:'secret',status:'invalid',statusCode:403,markedAt:'now'}],
    openCircuits:[{upstreamId:'mi',state:'open',remainingCooldownMs:60000,consecutiveFailures:4}],
  })));
  expect(html).toContain(value==='zh'?'Key #1 失效 (403)':'Key #1 invalid (403)');
  expect(html).toContain('60s');
  const info=html.slice(html.indexOf('class="provider-main-col"'), html.indexOf('class="provider-connection"'));
  const connection=html.slice(html.indexOf('class="provider-connection"'),html.indexOf('class="provider-bound-col"'));
  expect(info).toContain('MiMo');
  expect(info).toContain(provider.baseUrl);
  expect(info).not.toMatch(/protocol |net-pill-btn/);
  expect(connection).toContain('protocol openai');
  expect(connection).toContain('net-pill-btn');
  expect(connection).not.toMatch(/403|60s/);
  expect(html).not.toContain('secret');
  expect(html.slice(html.indexOf('class="icon-actions"'))).not.toMatch(/403|60s/);
  expect(noop).not.toHaveBeenCalled();
});
