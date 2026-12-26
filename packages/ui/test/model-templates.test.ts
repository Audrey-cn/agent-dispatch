import { expect, it } from 'vitest';
import type { DiscoveredModel, Slot, Upstream, ModelCapabilityRecord } from '../src/api/client';
import { enrollModels, presetFamilies, providerCatalog } from '../src/provider-catalog';
import { lookupModelDefaults, primarySettings, thinkingDefaults } from '../src/model-defaults';
import { inferDefaultModelForUpstream, getKnownModelsForUpstream } from '../src/components/ModelSelect';
import { toggleEffort } from '../src/components/SlotThinking';
import { nativeDefault } from '../src/vision-policy';
import { saveGroupDraft } from '../src/orchestration';
import { PROVIDER_PRESETS } from '../src/presets';

const provider = {id:'u',baseUrl:'https://example.invalid',protocol:'openai',enabled:true,hasApiKey:true,
  sanitizer:{downgradeImagesToText:false},defaultModel:'main',enabledModels:['main','small'],
  modelHints:{main:{maxTokens:64000,supportsImages:true,efforts:['low','high'],defaultEffort:'high'},
    small:{maxTokens:8192,maxOutputTokens:1000}},
} as Upstream;
const target = {upstreamId:'u',model:'main'};
const existing = {slotId:'s',targets:[target],maxTokens:32000,maxOutputTokens:4096,
  supportsThinking:false,effortVariants:[],supportsImages:false} as Slot;

it('keeps plan choices explicit and uses exact endpoint and protocol matches in all selectors',()=>{
  expect([...presetFamilies.values()].flat()).toHaveLength(PROVIDER_PRESETS.length);
  for(const id of ['openai','openai-responses','mimo-plan','ark-coding','ark-coding-openai']) {
    const preset=PROVIDER_PRESETS.find(p=>p.id===id)!;
    const p={...provider,...preset,defaultModel:undefined,enabledModels:undefined,baseUrl:preset.baseUrl+'/'};
    expect(providerCatalog(p,[],[]).map(m=>m.id)).toEqual(preset.suggestedModels);
    expect(getKnownModelsForUpstream(p.id,[p])).toEqual(preset.suggestedModels);
    expect(inferDefaultModelForUpstream(p.id,[p])).toBe(preset.suggestedModels[0]);
    expect(getKnownModelsForUpstream(p.id,[{...p,baseUrl:p.baseUrl+'another-plan'}])).toEqual([]);
  }
});

it('retains only checked model metadata and conservative ceilings, without replacing the saved default',()=>{
  const fetched = [{id:'main',hint:{maxTokens:100000,maxOutputTokens:4000}},
    {id:'new',hint:{maxTokens:20000}}, {id:'other',hint:{maxTokens:100000}}] as DiscoveredModel[];
  const enrolled=enrollModels(provider,['new','main'],fetched);
  expect(enrolled.defaultModel).toBe('main');
  expect(enrolled.modelHints).toEqual({
    main:{...provider.modelHints?.main,maxOutputTokens:4000},new:{maxTokens:20000},
  });
  expect(enrollModels(provider,[],fetched)).toMatchObject({defaultModel:undefined,modelHints:undefined});
  expect(provider.modelHints?.small).toBeDefined();
});

it('uses the same profile in new slots and automatic groups, without enabling images on trust',()=>{
  const settings=primarySettings('main',provider);
  expect(settings).toMatchObject({maxTokens:64000,maxOutputTokens:32000,supportsThinking:true,
    effortVariants:[{effort:'low'},{effort:'high'}],defaultEffort:'high'});
  expect(nativeDefault(target,[provider],[])).toBe(false);
  expect(primarySettings('main',{...provider,modelHints:undefined}).maxTokens).toBe(262144);
  const draft = {...existing,...settings,kind:'orchestrator' as const,autoContext:true,targets:[target,{...target,model:'small'}]};
  const routes={version:1 as const,defaultSlotId:'s',slots:[]};
  expect(saveGroupDraft(routes,'',draft,[provider]).slots[0]).toMatchObject({maxTokens:8192,maxOutputTokens:4096});
  expect(saveGroupDraft(routes,'',{...draft,autoContext:false},[provider]).slots[0]).toMatchObject({
    maxTokens:64000,maxOutputTokens:32000,
  });
});

it('respects saved settings, selected variants and explicit thinking evidence',()=>{
  expect(primarySettings('main',provider,undefined,existing)).toMatchObject({
    maxTokens:32000,maxOutputTokens:4096,supportsThinking:false,effortVariants:[],
  });
  const slot={...existing,...thinkingDefaults('main',undefined,provider)};
  expect(toggleEffort(slot,'high').defaultEffort).toBeUndefined();
  expect(toggleEffort(slot,'medium').defaultEffort).toBe('high');
  const disabled = {supportsThinking:false,source:'manual'} as ModelCapabilityRecord;
  expect(thinkingDefaults('main',disabled,provider)).toMatchObject({supportsThinking:false,effortVariants:[],defaultEffort:undefined});
  expect(thinkingDefaults('main',{...disabled,imageOnly:true},provider).defaultEffort).toBe('high');
  expect(thinkingDefaults('private',undefined,{...provider,modelHints:{private:{defaultEffort:'xhigh'}}}))
    .toMatchObject({defaultEffort:'xhigh',effortVariants:[{effort:'xhigh'}]});
});

it.each([
  ['gemini-4-neon',1048576,65536,4], ['gemini-4-carbon',1048576,32768,3],
  ['openai/gpt-4.1',1047576,32768,0], ['gpt-6.2-sol',1050000,128000,3],
  ['deepseek-v4-pro',1000000,384000,2], ['mimo-v2.6-pro',1048576,131072,2],
  ['MiniMax-M4',1000000,131072,2], ['kimi-for-coding',1000000,65536,2],
  ['claude-haiku-5-5',1000000,128000,4], ['qwen3-coder-plus',1000000,65536,0],
] as const)('uses a specific template for %s',(id,maxTokens,maxOutputTokens,count)=>{
  const d=lookupModelDefaults(id);
  expect(d).toMatchObject({maxTokens,maxOutputTokens,matched:true,supportsThinking:count>0});
  expect(d.recommendedEfforts).toHaveLength(count);
  expect(d.maxTokens).toBeGreaterThanOrEqual(2*d.maxOutputTokens);
});

it('does not infer a model from the relay name, and keeps public arrays isolated',()=>{
  expect(lookupModelDefaults('deepseek/unknown').matched).toBe(false);
  expect(lookupModelDefaults('notgemini-4-neon').matched).toBe(false);
  lookupModelDefaults('gemini-4-neon').recommendedEfforts.pop();
  expect(lookupModelDefaults('gemini-4-neon').recommendedEfforts).toEqual(['low','medium','high','xhigh']);
});
