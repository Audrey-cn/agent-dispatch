import { expect, it } from 'vitest';
import { endpoint } from '../../core/src/adapters/shared';
import { findProviderPreset, presetFamilyName, PROVIDER_PRESETS } from '../src/presets';

function preset(id: string) {
  const item = PROVIDER_PRESETS.find(p => p.id === id);
  if (!item) throw new Error('Missing preset ' + id);
  return item;
}

it('keeps provider identities distinct and round-trips each concrete endpoint', () => {
  expect(new Set(PROVIDER_PRESETS.map(p => p.id)).size).toBe(PROVIDER_PRESETS.length);
  for (const p of PROVIDER_PRESETS) {
    expect(new Set(p.suggestedModels).size).toBe(p.suggestedModels.length);
    if (!p.baseUrl) {
      expect(findProviderPreset(p)).toBeUndefined();
      continue;
    }
    const url = new URL(p.baseUrl);
    expect(url.protocol).toBe(p.planType === 'local' ? 'http:' : 'https:');
    expect(url.username + url.password + url.search + url.hash).toBe('');
    expect(findProviderPreset({ protocol: p.protocol, baseUrl: p.baseUrl + '///' })).toBe(p);
  }
});

it('never borrows suggestions from another protocol or a lookalike endpoint', () => {
  const baseUrl = 'https://api.openai.com/v1';
  expect(findProviderPreset({ baseUrl, protocol: 'openai' })?.id).toBe('openai');
  expect(findProviderPreset({ baseUrl, protocol: 'openai-responses' })?.id).toBe('openai-responses');
  expect(findProviderPreset({ baseUrl, protocol: 'anthropic' })).toBeUndefined();
  for (const value of [
    'https://api.deepseek.com.example.org', 'https://api.deepseek.com/anthropic',
    baseUrl + '0', baseUrl + '/proxy', baseUrl + '?account=other', '',
  ]) expect(findProviderPreset({ baseUrl: value, protocol: 'openai' })).toBeUndefined();
});

it('keeps subscriptions and metered APIs separate through the gateway URL builder', () => {
  const ark = 'https://ark.cn-beijing.volces.com/api';
  for (const [id, path] of [
    ['ark-coding', ark + '/coding/v1/messages'],
    ['ark-coding-openai', ark + '/coding/v3/chat/completions'],
    ['ark-agent', ark + '/plan/v3/chat/completions'],
    ['ark-agent-anthropic', ark + '/plan/v1/messages'],
    ['ark', ark + '/v3/chat/completions'],
    ['ark-anthropic', ark + '/compatible/v1/messages'],
    ['opencode-go', 'https://opencode.ai/inference/go/anthropic/v1/messages'],
    ['opencode-go-openai', 'https://opencode.ai/inference/go/openai/v1/chat/completions'],
    ['opencode-api', 'https://opencode.ai/inference/openai/v1/chat/completions'],
  ] as const) {
    const { protocol, baseUrl } = preset(id);
    const messages = protocol === 'anthropic';
    expect(endpoint(baseUrl, messages ? '/messages' : '/chat/completions', 'v1', messages).href).toBe(path);
  }
  expect(preset('ark-coding').planType).toBe('plan');
  expect(preset('ark-anthropic').planType).toBe('api');
});

it('groups regional and plan variants without sharing keys, endpoints or account-specific model IDs', () => {
  for (const ids of [
    ['kimi-coding', 'kimi-coding-global', 'moonshot', 'moonshot-global'],
    ['glm-coding', 'z-ai-coding', 'glm', 'z-ai'],
    ['minimax-cn', 'minimax-intl', 'minimax-api-cn', 'minimax-api-intl'],
    ['ark-coding', 'ark-agent', 'ark'],
    ['opencode-go', 'opencode-api'],
  ]) {
    const variants = ids.map(preset);
    expect(new Set(variants.map(p => p.baseUrl)).size).toBe(ids.length);
    for (const lang of ['en', 'zh'] as const) {
      expect(new Set(variants.map(p => presetFamilyName(p, lang))).size).toBe(1);
    }
  }
  expect(presetFamilyName(preset('custom'), 'zh')).toBe(preset('custom').nameZh);
  expect(preset('z-ai-coding').baseUrl).toBe('https://api.z.ai/api/coding/paas/v4');
  expect(preset('minimax-cn').baseUrl).toBe('https://api.minimax.cn/anthropic');
  for (const id of ['kimi-coding', 'kimi-coding-global']) {
    expect(preset(id).suggestedModels).toContain('kimi-for-coding');
    expect(preset(id).suggestedModels).not.toContain('kimi-k3.1-pro');
  }
  expect(preset('moonshot-global').suggestedModels).toContain('kimi-k3.1-pro');
  for (const id of ['deepseek', 'deepseek-anthropic']) {
    expect(preset(id).suggestedModels).toEqual(['deepseek-flash', 'deepseek-v4-pro']);
  }
  expect(preset('google').suggestedModels).not.toContain('gemini-2.5-pro');
  expect(preset('google').suggestedModels).not.toContain('gemini-2.5-flash');
});

it('separates billing credentials for the same origin even on different plan paths',async()=>{
  const { differentPlans } = await import('../src/presets');
  expect(differentPlans(preset('ark-coding'),preset('ark-coding-openai'))).toBe(false);
  expect(differentPlans(preset('ark-coding'),preset('ark-agent-anthropic'))).toBe(true);
  expect(differentPlans(preset('ark-anthropic'),preset('ark-coding'))).toBe(true);
  expect(differentPlans(preset('minimax-cn'),preset('minimax-api-cn'))).toBe(true);
  expect(differentPlans(preset('deepseek'),preset('deepseek-anthropic'))).toBe(false);
});

it('tracks the December 2026 catalog: retired k3, new flagships and the StepFun preset', () => {
  for (const id of ['kimi-coding', 'kimi-coding-global']) {
    expect(preset(id).suggestedModels).toEqual(['kimi-for-coding', 'k3.1-pro', 'k3.1-pro-highspeed']);
    expect(preset(id).hintZh).toContain('262144');
    expect(preset(id).hintEn).toContain('1M context');
    expect(preset(id).hintEn).toContain('256K');
  }
  for (const id of ['moonshot', 'moonshot-global']) {
    expect(preset(id).suggestedModels).toEqual(['kimi-k3.1-pro', 'kimi-k3.2-flash', 'kimi-k3']);
  }
  for (const id of ['opencode-go', 'opencode-go-openai', 'opencode-api']) {
    expect(preset(id).suggestedModels).toEqual(['kimi-k3.1-pro', 'deepseek-v4.1-flash', 'mimo-v2.6-pro']);
  }
  for (const id of ['ark-coding', 'ark-coding-openai', 'ark-agent', 'ark-agent-anthropic']) {
    expect(preset(id).suggestedModels).toContain('doubao-seed-2.2-turbo');
  }
  expect(preset('qwen').suggestedModels).toEqual(['qwen4-max', 'qwen3-max', 'qwen3-coder-plus', 'qwen3.8-flash']);
  expect(preset('openai').suggestedModels).toEqual(['gpt-6.3-astra', 'gpt-6.2-sol']);
  expect(preset('openai-responses').suggestedModels)
    .toEqual(['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra']);
  expect(preset('anthropic').suggestedModels)
    .toEqual(['claude-sonnet-5-6', 'claude-opus-5-6', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5']);
  expect(preset('google').suggestedModels)
    .toEqual(['gemini-4-neon', 'gemini-4-hydrogen', 'gemini-4-helium', 'gemini-3.8-flash', 'gemini-3.5-flash-lite']);
  expect(preset('stepfun')).toMatchObject({
    family: 'stepfun', planType: 'api', protocol: 'openai',
    baseUrl: 'https://api.stepfun.com/v1', suggestedModels: ['step-5'],
  });
  expect(preset('stepfun').suggestedModels).not.toContain('step-5-preview');
});

it('separates CCHHSS AI presets across OpenAI Chat, Responses, and Anthropic Messages protocols', () => {
  expect(findProviderPreset({ baseUrl: 'https://cchhss.com/v1/', protocol: 'openai' })?.id).toBe('cchhss');
  expect(findProviderPreset({ baseUrl: 'https://cchhss.com/v1', protocol: 'openai-responses' })?.id).toBe('cchhss-responses');
  expect(findProviderPreset({ baseUrl: 'https://cchhss.com', protocol: 'anthropic' })?.id).toBe('cchhss-anthropic');
  expect(findProviderPreset({ baseUrl: 'https://cchhss.com/v1', protocol: 'anthropic' })).toBeUndefined();
  expect(findProviderPreset({ baseUrl: 'https://cchhss.com.example.org/v1', protocol: 'openai' })).toBeUndefined();
  expect(endpoint(preset('cchhss').baseUrl, '/chat/completions', 'v1', false).href)
    .toBe('https://cchhss.com/v1/chat/completions');
  expect(endpoint(preset('cchhss-responses').baseUrl, '/responses', 'v1', false).href)
    .toBe('https://cchhss.com/v1/responses');
  expect(endpoint(preset('cchhss-anthropic').baseUrl, '/messages', 'v1', true).href)
    .toBe('https://cchhss.com/v1/messages');
  for (const id of ['cchhss', 'cchhss-responses', 'cchhss-anthropic']) {
    expect(preset(id).planType).toBe('aggregator');
    expect(presetFamilyName(preset(id), 'en')).toBe('CCHHSS AI');
  }
  expect(preset('cchhss').suggestedModels).toContain('minimax-m4');
  expect(preset('cchhss').suggestedModels).not.toContain('kimi-k3.1-pro');
});

it('separates MartLLM presets across OpenAI Chat, Responses, and Anthropic Messages protocols', () => {
  expect(findProviderPreset({ baseUrl: 'https://api.martllm.com/v1/', protocol: 'openai' })?.id).toBe('martllm');
  expect(findProviderPreset({ baseUrl: 'https://api.martllm.com/v1', protocol: 'openai-responses' })?.id).toBe('martllm-responses');
  expect(findProviderPreset({ baseUrl: 'https://api.martllm.com', protocol: 'anthropic' })?.id).toBe('martllm-anthropic');
  expect(findProviderPreset({ baseUrl: 'https://api.martllm.com/v1', protocol: 'anthropic' })).toBeUndefined();
  expect(findProviderPreset({ baseUrl: 'https://api.martllm.com.example.org/v1', protocol: 'openai' })).toBeUndefined();
  expect(endpoint(preset('martllm').baseUrl, '/chat/completions', 'v1', false).href)
    .toBe('https://api.martllm.com/v1/chat/completions');
  expect(endpoint(preset('martllm-responses').baseUrl, '/responses', 'v1', false).href)
    .toBe('https://api.martllm.com/v1/responses');
  expect(endpoint(preset('martllm-anthropic').baseUrl, '/messages', 'v1', true).href)
    .toBe('https://api.martllm.com/v1/messages');
  for (const id of ['martllm', 'martllm-responses', 'martllm-anthropic']) {
    expect(preset(id).planType).toBe('aggregator');
    expect(presetFamilyName(preset(id), 'en')).toBe('MartLLM');
    expect(preset(id).suggestedModels.every(model => model.includes('/'))).toBe(true);
  }
  expect(preset('martllm-anthropic').suggestedModels.some(model => model.startsWith('anthropic/'))).toBe(false);
});
