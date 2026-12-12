import { Check, ChevronUp, Minus, Power, Server, Sparkles, Waypoints, X } from 'lucide-react';
import { MirageLogo } from './MirageLogo';
import { Research } from './Research';
import type { Page } from './Workspace';
import { useI18n } from '../i18n';
export type OnboardingMode = 'hidden' | 'modal' | 'floating' | 'minimized';
interface Props {
  setLang: (lang: 'zh' | 'en') => void;
  mode: OnboardingMode;
  newSetup?: boolean;
  onModeChange: (m: OnboardingMode) => void;
  onDismissForever: () => void;
  onNavigate: (page: Page) => void;
  onEnableBridge: () => void;
  progress: { hasUpstreams: boolean; hasSlots: boolean; isBridged: boolean };
}
export default function WelcomeModal({
  setLang,
  mode,
  newSetup,
  onModeChange,
  onDismissForever,
  onNavigate,
  onEnableBridge,
  progress: p,
}: Props) {
  const { lang, t } = useI18n(),
    L = (cn: string, en: string) => (lang === 'zh' ? cn : en);
  if (mode === 'hidden') return null;
  const go = (page: Page) => {
    onModeChange('minimized');
    onNavigate(page);
  };
  const steps = [
    {
      icon: Server,
      title: L('连接供应商', 'Connect a provider'),
      sub: L(
        '填写 API 地址和密钥，也可以导入已有配置。',
        'Enter the API endpoint and key, or import a configuration.',
      ),
      action: () => go('upstreams'),
      done: p.hasUpstreams,
    },
    {
      icon: Waypoints,
      title: L('为槽位命名', 'Name your first slot'),
      sub: L('选择一个模型，或把多个模型编排到一起。', 'Use a single model or combine several in one slot.'),
      action: () => go('routing'),
      done: p.hasSlots,
    },
    {
      icon: Power,
      title: L('连接 Antigravity（可选）', 'Connect Antigravity (optional)'),
      sub: L(
        '备份当前配置，写入后重启 Antigravity。',
        'Back up your configuration, apply changes and restart Antigravity.',
      ),
      action: () => {
        go('routing');
        onEnableBridge();
      },
      done: p.isBridged,
    },
  ];
  const count = steps.filter((s) => s.done).length;
  if (mode === 'minimized')
    return (
      <button className="guide-pill" onClick={() => onModeChange('floating')}>
        <Sparkles size={14} />
        {L('新手引导', 'Setup')} {count}/3 <ChevronUp size={15} />
      </button>
    );
  return (
    <section
      className={'guide ' + (mode === 'floating' ? 'compact' : '')}
      aria-label={L('新手引导', 'Setup')}
    >
      <div className="work-label">
        <MirageLogo size={mode === 'modal' ? 44 : 28} />
        <div>
          <button className="text-button" onClick={() => setLang(lang === 'zh' ? 'en' : 'zh')}>
            {lang === 'zh' ? 'English' : '简体中文'}
          </button>
          <button
            className="icon-button"
            aria-label={L('收起', 'Minimize')}
            onClick={() => onModeChange('minimized')}
          >
            <Minus size={15} />
          </button>
          <button className="icon-button" aria-label={t.modal.close} onClick={onDismissForever}>
            <X size={16} />
          </button>
        </div>
      </div>
      <h1>{count === 3 ? L('配置完成', 'All set') : L('配置你的 Mirage', 'Set up Mirage')}</h1>
      <p>
        {L(
          '前两步完成后即可使用本机 API。接管前会先展示变更并备份。',
          'The first two steps enable the local API. Review changes before connecting Antigravity.',
        )}
      </p>
      <div className="steps">
        {steps.map(({ icon: Icon, title, sub, action, done }, i) => (
          <div
            className="guide-step"
            key={i}
            data-done={done}
            aria-current={!done && (i === 0 || steps[i - 1]!.done) ? 'step' : undefined}
          >
            <span className={'route-tile ' + (done ? 'tint1' : '')}>
              {done ? <Check size={18} /> : <Icon size={18} />}
            </span>
            <div>
              <strong>{title}</strong>
              <small>{sub}</small>
            </div>
            <button
              disabled={i > 0 && !steps[i - 1]!.done && !done}
              className={
                done ? 'text-button' : i > 0 && !steps[i - 1]!.done ? 'secondary-button' : 'primary-button'
              }
              onClick={done && i === 2 ? onDismissForever : action}
            >
              {done
                ? L('已完成', 'Done')
                : [L('去添加', 'Add'), L('去配置', 'Set up'), L('查看变更', 'Review')][i]}
            </button>
          </div>
        ))}
      </div>
      {mode === 'modal' && newSetup && count === 0 && <Research surface="welcome" />}
      <div className="guide-links">
        <button onClick={() => go('ecosystem')}>{L('接入其他客户端', 'Connect other clients')}</button>
        <button onClick={() => go('capabilities')}>{L('扩展能力', 'Capabilities')}</button>
        <button onClick={() => go('orchestrator')}>{L('协同编排', 'Orchestration')}</button>
        <button onClick={onDismissForever}>
          {count === 3 ? L('进入工作区', 'Open workspace') : L('跳过引导', 'Skip setup')}
        </button>
      </div>
    </section>
  );
}
