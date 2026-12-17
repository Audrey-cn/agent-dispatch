import {expect,it,vi} from 'vitest';
import {DispatchAdminClient, type ModelCapabilityRecord, type Upstream, type RecordEntry} from '../src/api/client';
import {inferDefaultModelForUpstream} from '../src/components/ModelSelect';
import {configurationLinks,diagnoseRecord,requestResult} from '../src/components/inspector/analyze';
import {resolveAutoThinkingTiers} from '../src/model-defaults';
import {nativeDefault} from '../src/vision-policy';

const provider = {id:'one',enabled:true,hasApiKey:true,baseUrl:'https://test.invalid',defaultModel:'gpt-4o',
  enabledModels:['gpt-4o','verified-reader'],sanitizer:{downgradeImagesToText:false}} as Upstream;
const target = {upstreamId:'one',model:'verified-reader'};
const verified = {...target,imageEvidence:'verified',supportsImages:true,imageOnly:true,supportsThinking:false} as ModelCapabilityRecord;

it('does not turn on image delivery based on a model family name or a stale legacy capability',()=>{
  const preset = {upstreamId:'one',model:'gpt-4o'};
  expect(nativeDefault(preset,[provider],[])).toBe(false);
  expect(nativeDefault(preset,[provider],[{...verified,...preset,imageEvidence:undefined}])).toBe(false);
  expect(nativeDefault(target,[provider],[verified])).toBe(true);
  expect(nativeDefault(target,[provider],[{...verified,imageEvidence:'manual'}])).toBe(true);
  expect(nativeDefault(target,[provider],[{...verified,imageEvidence:'rejected',supportsImages:false}])).toBe(false);
  expect(nativeDefault(target,[{...provider,sanitizer:{...provider.sanitizer,downgradeImagesToText:true}}],[verified])).toBe(false);
});
it('prioritizes proven models over presets for a group reader and ignores an image-only result for thinking',()=>{
  expect(inferDefaultModelForUpstream('one',[provider],undefined,'vision',[verified])).toBe(target.model);
  expect(resolveAutoThinkingTiers('gemini-4-neon',verified)).toMatchObject({supportsThinking:true,source:'preset'});
});
it('binds a synthetic probe to only the requested slot, provider and model',async()=>{
  const requests:unknown[]=[];
  vi.stubGlobal('fetch',vi.fn(async (_url:string,init:RequestInit)=>{
    requests.push(JSON.parse(String(init.body)));return Response.json({ok:true});
  }));
  try {
    const client=new DispatchAdminClient({baseUrl:'http://127.0.0.1:1',adminToken:'fixture'});
    await client.probeVision({...target,maxOutputTokensCap:30},'primary');
    expect(requests).toEqual([{...target,slotId:'primary',multimodal:true,visionOnly:true}]);
  } finally { vi.unstubAllGlobals(); }
});
it('distinguishes an upstream rejecting vision from bad tool fields',()=>{
  const record={statusCode:422,sanitizations:[{rule:'image_rejected'}]} as RecordEntry;
  expect(diagnoseRecord(record,'zh')?.advice).toContain('图片处理');
});
it('distinguishes recovery, missing configuration, unrelated errors and interrupted output',()=>{
  const record=(statusCode:number,...rules:string[])=>({statusCode,
    sanitizations:rules.map(rule=>({rule,detail:''}))}) as RecordEntry;
  const read=record(200,'image_rejected','global_vision','vision_relayed');
  expect(configurationLinks(read)).toEqual(['vision']);
  expect(diagnoseRecord(read,'zh')?.title).toContain('已代读');
  expect(requestResult(read,'zh').label).toBe('已代读');
  expect(configurationLinks(record(503,'backup_unavailable'))).toEqual(['failure']);
  expect(configurationLinks(record(422,'web_search_unavailable'))).toEqual(['search']);
  const noImage = record(200,'image_sidecar_unconfigured');
  expect(configurationLinks(noImage)).toEqual(['image']);
  expect(configurationLinks(record(429,'image_sidecar_routed'))).toEqual(['image']);
  expect(requestResult(noImage,'zh')).toEqual({tone:'warning',label:'未生成图片'});
  expect(diagnoseRecord(noImage,'en')?.title).toBe('Image not generated');
  expect(configurationLinks(record(400,'google_tool_attachment_text'))).toEqual([]);
  expect(requestResult({...read,responseState:'incomplete'},'zh').label).not.toContain('已代读');
});

it('includes enrolled models when the provider has no default model and hides non-chat candidates', async ()=>{
  const {suggestVisionProbe}=await import('../src/vision');
  const routes={version:1 as const,defaultSlotId:'',slots:[]};
  expect(suggestVisionProbe(target,[{...provider,defaultModel:'',enabledModels:['embedding-v2','gemini-4-neon']}],routes,[]))
    .toEqual({upstreamId:'one',model:'gemini-4-neon'});
});

it('offers an automatic check only for an eligible new or changed primary without a reader', async () => {
  const { shouldCheckAfterSave } = await import('../src/vision-policy');
  const base = {slotId:'a', displayName:'a', maxTokens:8192, maxOutputTokens:1024, supportsImages:false, targets:[target]};
  const old = {...base, targets:[{...target, model:'other'}]};
  for (const kind of ['slot','orchestrator'] as const) {
    const slot = {...base,kind};
    expect(shouldCheckAfterSave(slot, undefined, [provider], [])).toBe(true);
    expect(shouldCheckAfterSave(slot, old, [provider], [])).toBe(true);
    expect(shouldCheckAfterSave(slot, {...slot,displayName:'rename'}, [provider], [])).toBe(false);
    expect(shouldCheckAfterSave(slot, undefined, [provider], [verified])).toBe(false);
    expect(shouldCheckAfterSave(slot, undefined, [provider], [{...verified,supportsImages:false,imageEvidence:'manual'}])).toBe(false);
    expect(shouldCheckAfterSave(slot, undefined, [{...provider,enabled:false}], [])).toBe(false);
    expect(shouldCheckAfterSave({...slot,visionFallback:target}, undefined, [provider], [])).toBe(false);
    expect(shouldCheckAfterSave({...slot,targets:[{...target,model:'text-embedding-3'}]}, undefined, [provider], [])).toBe(false);
    expect(shouldCheckAfterSave({...slot,synergy:{enabled:true,auxiliaryRoles:[{id:'r',kind:'vision',target}]}}, undefined,[provider],[])).toBe(false);
  }
});
