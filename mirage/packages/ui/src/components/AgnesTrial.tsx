import { ArrowRight, ArrowUpRight, Check, Zap } from 'lucide-react';
import { AGNES_MODEL, type TrialMode } from '../agnes-trial';
import { useI18n } from '../i18n';
import './agnes-trial.css';

export function AgnesTrial({ mode, fill, standalone = false }: {
  mode: TrialMode;
  fill: () => void;
  standalone?: boolean;
}) {
  const zh = useI18n().lang === 'zh';
  const title = zh ? '免费 API 试用' : 'Free API trial';
  return (
    <section className={`agnes-trial${standalone ? ' standalone' : ''}`} aria-label={title}>
      <div className="agnes-heading">
        <strong><Zap size={14} aria-hidden="true"/>{title}</strong>
        <span>Agnes AI</span>
        <code>{AGNES_MODEL}</code>
      </div>
      {standalone && <p>{zh
        ? '先在 Agnes AI 控制台获取密钥。Mirage 可以帮你填入协议、地址并选好模型。'
        : 'Get an API key from Agnes AI. Mirage can fill in the protocol, endpoint and model for you.'}</p>}
      <p>{zh
        ? '适用于 default 用户，Agent Plan 另计。试用价和限流可能变化，请先核对密钥所属方案。'
        : 'For default users. Agent Plan is billed separately. Trial pricing and rate limits may change.'}</p>
      <div className="agnes-actions">
        <a href="https://platform.agnes-ai.com/" target="_blank" rel="noopener noreferrer">
          {zh ? '获取 API Key' : 'Get API key'}<ArrowUpRight size={13} aria-hidden="true"/>
        </a>
        <a href="https://agnes-ai.com/en/docs/pricing" target="_blank" rel="noopener noreferrer">
          {zh ? '价目表' : 'Pricing'}<ArrowUpRight size={13} aria-hidden="true"/>
        </a>
        {mode === 'filled'
          ? <span role="status"><Check size={14} aria-hidden="true"/>{zh ? '已填入，粘贴密钥后保存' : 'Ready. Paste your key and save.'}</span>
          : <button type="button" className="secondary-button" disabled={mode !== 'ready'} onClick={fill}>
              {mode === 'ready'
                ? <>{zh ? '填入配置' : 'Fill in settings'}<ArrowRight size={13} aria-hidden="true"/></>
                : zh ? '仅限空白草稿' : 'Blank drafts only'}
            </button>}
      </div>
    </section>
  );
}
