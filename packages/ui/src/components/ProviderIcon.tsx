import './provider-icon.css';

// Match service endpoints only. Display names, protocols and model IDs can
// describe a different vendor when a compatible gateway is in use.
const brands = new Map(Object.entries({
  'api.xiaomimimo.com': 'mimo',
  'token-plan-cn.xiaomimimo.com': 'mimo',
  'token-plan.xiaomimimo.com': 'mimo',
  'token-plan-sgp.xiaomimimo.com': 'mimo',
  'apihub.agnes-ai.com': 'agnes',
  'api.agnes-ai.com': 'agnes',
  'api.minimaxi.com': 'minimax',
  'api.minimax.cn': 'minimax',
  'api.minimax.io': 'minimax',
  'api.minimax.chat': 'minimax',
  'api.kimi.com': 'kimi',
  'api.kimi.ai': 'kimi',
  'api.moonshot.cn': 'moonshot',
  'api.moonshot.ai': 'moonshot',
  'open.bigmodel.cn': 'zhipu',
  'api.z.ai': 'zai',
  'opencode.ai': 'opencode',
  'api.deepseek.com': 'deepseek',
  'dashscope.aliyuncs.com': 'qwen',
  'dashscope-intl.aliyuncs.com': 'qwen',
  'dashscope-us.aliyuncs.com': 'qwen',
  'api.openai.com': 'openai',
  'api.anthropic.com': 'claude',
  'generativelanguage.googleapis.com': 'gemini',
  'api.siliconflow.cn': 'siliconflow',
  'api.siliconflow.com': 'siliconflow',
  'openrouter.ai': 'openrouter',
  'ollama.com': 'ollama',
  'api.groq.com': 'groq',
  'api.mistral.ai': 'mistral',
  'api.x.ai': 'xai',
  'api-inference.modelscope.cn': 'modelscope',
  'api.together.xyz': 'together',
  'api.together.ai': 'together',
  'api.perplexity.ai': 'perplexity',
  'aihubmix.com': 'aihubmix',
  'api.stepfun.com': 'stepfun',
  'api.stepfun.ai': 'stepfun',
  'cchhss.com': 'cchhss',
  'api.martllm.com': 'martllm',
}));

export function providerBrand(baseUrl?: string) {
  if (!baseUrl) return;
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return;
    const host = url.hostname.replace(/\.$/, '');
    if (/^ark\.[a-z0-9-]+\.volces\.com$/.test(host)) return 'volcengine';
    if (url.port === '11434' && ['localhost', '127.0.0.1', '[::1]'].includes(host)) return 'ollama';
    return brands.get(host);
  } catch {
    return undefined;
  }
}

interface ProviderIconProps {
  provider: { name: string; baseUrl?: string };
  size?: number;
  className?: string;
}

export function ProviderIcon({ provider, size = 36, className }: ProviderIconProps) {
  const brand = providerBrand(provider.baseUrl);
  return (
    <span aria-hidden="true" className={className ? 'provider-icon ' + className : 'provider-icon'}
      data-provider-brand={brand} style={{ width: size, height: size, fontSize: Math.round(size * 0.46) }}>
      {!brand && (Array.from(provider.name.trim())[0]?.toUpperCase() || '?')}
    </span>
  );
}
