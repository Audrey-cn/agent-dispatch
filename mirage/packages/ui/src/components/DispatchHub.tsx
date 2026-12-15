import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  Check,
  CheckCircle2,
  Copy,
  ShieldCheck,
  Terminal,
  X,
} from 'lucide-react';
import type {
  ConnectPromptReceipt,
  DispatchAPI,
  HeadlessAccess,
  HeadlessControl,
} from '../api/client';
import { toggleHeadlessAccess } from '../dispatch';
import { useLang } from '../i18n';
import './dispatch-hub.css';

type Receipt = Awaited<ReturnType<NonNullable<DispatchAPI['verification']>>>;
const PROMPT_TTL_MS = 300_000;

export function verificationTransition(
  previous: Receipt | undefined,
  next: Receipt | undefined,
  prompt: ConnectPromptReceipt | undefined,
  now = Date.now(),
): 'verified' | 'expired' | null {
  if (!prompt || !next) return null;
  if (next.pending?.code === prompt.code && next.pending.expiresAt > now && now < prompt.expiresAt) {
    return null;
  }
  const last = next.last;
  const fresh = !!last && !last.stale && last.verifiedAt >= prompt.expiresAt - PROMPT_TTL_MS &&
    (previous?.last ? last.verifiedAt > previous.last.verifiedAt : last.verifiedAt <= now);
  return fresh ? 'verified' : 'expired';
}

const AGENT_LABELS: Record<string, string> = {
  claude: 'Claude Code',
  'claude-desktop': 'Claude Desktop',
  codex: 'Codex',
  gemini: 'Gemini CLI',
  antigravity: 'Antigravity',
  opencode: 'OpenCode',
  hermes: 'Hermes',
  pi: 'Pi',
};

export type DispatchHubInitial = {
  policy?: HeadlessAccess;
  receipt?: Receipt;
};

export default function DispatchHub({
  api,
  initial,
}: {
  api: DispatchAPI;
  initial?: DispatchHubInitial;
}) {
  const zh = useLang() === 'zh';
  const t = (cn: string, en: string) => (zh ? cn : en);

  const [policy, setPolicy] = useState<HeadlessAccess | undefined>(initial?.policy);
  const [receipt, setReceipt] = useState<Receipt | undefined>(initial?.receipt);
  const [busyAccess, setBusyAccess] = useState(false);
  const [accessError, setAccessError] = useState(false);

  const [promptInfo, setPromptInfoState] = useState<ConnectPromptReceipt>();
  const promptRef = useRef<ConnectPromptReceipt | undefined>(undefined);
  const setPromptInfo = useCallback((value?: ConnectPromptReceipt) => {
    promptRef.current = value;
    setPromptInfoState(value);
  }, []);
  const [promptNotice, setPromptNotice] = useState<'copied' | 'manual' | 'error' | 'expired'>();

  const prevReceipt = useRef<Receipt | undefined>(undefined);

  const refreshAll = useCallback(async () => {
    const [acc, ver] = await Promise.allSettled([
      api.headlessAccess?.(),
      api.verification?.(),
    ]);
    if (acc.status === 'fulfilled') setPolicy(acc.value);
    if (ver.status === 'fulfilled') {
      const next = ver.value;
      const previous = prevReceipt.current;
      const outcome = verificationTransition(previous, next, promptRef.current);
      if (outcome === 'verified') {
        setPromptInfo(undefined);
        setPromptNotice(undefined);
        window.dispatchEvent(new CustomEvent('mirage-agent-connected'));
      } else if (outcome === 'expired') {
        setPromptInfo(undefined);
        setPromptNotice('expired');
      } else if (!promptRef.current && previous?.pending && next?.last &&
          next.last.verifiedAt !== previous.last?.verifiedAt) {
        window.dispatchEvent(new CustomEvent('mirage-agent-connected'));
      }
      prevReceipt.current = next;
      setReceipt(next);
    }
  }, [api, setPromptInfo]);

  useEffect(() => {
    void refreshAll();
    const onFocus = () => void refreshAll();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [refreshAll]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      void refreshAll();
    }, receipt?.pending ? 1200 : 12000);
    return () => window.clearInterval(timer);
  }, [refreshAll, receipt?.pending]);

  const toggleMaster = async (key: HeadlessControl = 'enabled') => {
    if (!policy || !api.setHeadlessAccess || busyAccess) return;
    setBusyAccess(true);
    setAccessError(false);
    try {
      const result = await toggleHeadlessAccess(api, key, policy);
      if (result.saved) setPolicy(result.saved);
      setAccessError(result.error);
    } finally {
      setBusyAccess(false);
      void refreshAll();
    }
  };

  const copyOneClickPrompt = async () => {
    if (!api.connectPrompt) return;
    setPromptNotice(undefined);
    try {
      const next = await api.connectPrompt(zh ? 'zh' : 'en');
      setPromptInfo(next);
      void refreshAll();
      try {
        await navigator.clipboard.writeText(next.prompt);
        setPromptNotice('copied');
      } catch {
        setPromptNotice('manual');
      }
    } catch {
      setPromptNotice('error');
    }
  };

  const last = receipt?.last;
  const connectedAgent =
    last && !last.stale && (AGENT_LABELS[last.agent] || last.agent || t('本机 Agent', 'Local agent'));
  const verifiedTime =
    last &&
    new Date(last.verifiedAt).toLocaleString(zh ? 'zh-CN' : 'en-GB', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });

  return (
    <div className="dispatch-hub" data-dispatch-hub="ready">
      <section className="dh-hero-equal">
        {/* Left Card: 调度开关 */}
        <article className="dh-card dh-equal-card" data-hub-card="master">
          <div className="dh-card-head">
            <div>
              <h2 className="dh-card-title">
                <ShieldCheck size={16} />
                {t('调度开关', 'Dispatch Switch')}
              </h2>
              <p className="dh-sub">
                {t(
                  '开启后启用全局 Agent 调度编排，接管已接入桌面端与 CLI 的任务外派请求。',
                  'Enable global Agent Dispatch orchestration for connected desktop and CLI agents.',
                )}
              </p>
            </div>
            <span className="dh-status-dot" data-tone={policy?.enabled ? 'active' : 'muted'}>
              {policy?.enabled ? t('已启用', 'Enabled') : t('已暂停', 'Paused')}
            </span>
          </div>

          {policy && (
            <div className="dh-action-well" data-state={policy.enabled ? 'on' : 'off'}>
              <div className="dh-well-copy">
                <strong>{t('启用 Agent 调度', 'Enable Agent Dispatch')}</strong>
                <small>
                  {policy.enabled
                    ? t('自动按「调度资源池」编排、执行并持续优化外派任务。', 'Routes, executes, and optimizes tasks using your Dispatch Pool.')
                    : t('当前已暂停，开启后立即恢复所有 Agent 的任务调度。', 'Paused. Turn on to resume task dispatch for all agents.')}
                </small>
              </div>
              <button
                type="button"
                role="switch"
                className="dh-switch"
                data-headless="enabled"
                aria-label={t('启用 Agent 调度', 'Enable Agent Dispatch')}
                aria-checked={policy.enabled}
                disabled={busyAccess}
                onClick={() => void toggleMaster('enabled')}
              />
            </div>
          )}
          {accessError && (
            <p role="alert" data-access-error className="dh-sub" style={{ color: 'var(--danger)', margin: 0 }}>
              {t('未能保存调度开关，已重新读取当前状态。', 'Could not save the dispatch switch. Current state was reloaded.')}
            </p>
          )}
        </article>

        {/* Right Card: 接入方式 */}
        <article className="dh-card dh-equal-card" data-hub-card="connect">
          <div className="dh-card-head">
            <div>
              <h2 className="dh-card-title">
                <Terminal size={16} />
                {t('接入方式', 'Connect')}
              </h2>
              <p className="dh-sub">
                {t(
                  '将接入提示词发送给任意桌面端或 CLI Agent，自动安装 Skill、对齐命令并完成校验。',
                  'Paste the prompt into any desktop or CLI agent to install the Skill, align the CLI, and verify.',
                )}
              </p>
            </div>
            {connectedAgent && policy?.enabled && (
              <span className="dh-badge" data-tone="accent" data-verified={last?.source}>
                <CheckCircle2 size={13} />
                {connectedAgent} · {verifiedTime}
              </span>
            )}
            {receipt?.pending && (
              <span className="dh-badge" data-tone="accent" data-verify="pending">
                <Activity size={13} />
                {t('等待回执…', 'Waiting…')}
              </span>
            )}
          </div>

          <div className="dh-action-well">
            <div className="dh-well-copy">
              <strong>{t('一句提示词接入任意 Agent', 'One-prompt universal setup')}</strong>
              <small>
                {t(
                  '支持 Claude Code、Codex、Antigravity 等主流 Agent，无需重启。',
                  'Works with Claude Code, Codex, Antigravity, and more — no restart needed.',
                )}
              </small>
            </div>
            <button
              type="button"
              className="primary-button dh-copy-btn"
              data-connect-prompt
              onClick={() => void copyOneClickPrompt()}
            >
              {promptNotice === 'copied' ? <Check size={14} /> : <Copy size={14} />}
              {promptNotice === 'copied'
                ? t('已复制提示词', 'Copied')
                : t('一键复制提示词', 'Copy prompt')}
            </button>
          </div>

          {promptNotice === 'error' && (
            <p role="alert" className="dh-sub" style={{ color: 'var(--danger)', margin: 0 }}>
              {t('暂时无法生成接入提示词，请确认内置调度引擎正常。', 'Unable to generate setup prompt.')}
            </p>
          )}
          {promptNotice === 'expired' && (
            <p role="alert" data-prompt-expired className="dh-sub" style={{ color: 'var(--danger)', margin: 0 }}>
              {t(
                '校验码已过期或权限已变更，请重新复制提示词。',
                'The verification code expired or permissions changed. Copy the prompt again.',
              )}
            </p>
          )}

          {promptInfo && (
            <div className="dh-prompt-box" data-prompt-preview>
              <div className="dh-card-head" style={{ alignItems: 'center' }}>
                <small style={{ color: 'var(--muted)' }}>
                  {promptNotice === 'copied'
                    ? t('已复制到剪贴板，发给目标 Agent 后此处自动显示校验结果。', 'Copied. Verification updates here automatically.')
                    : t('请手动复制以下提示词并发送给目标 Agent：', 'Copy and send this prompt to your agent:')}
                </small>
                <button
                  type="button"
                  className="text-button"
                  onClick={() => {
                    if (receipt?.pending && api.cancelVerification) {
                      void api.cancelVerification(receipt.pending.code).then(() => {
                        setPromptInfo(undefined);
                        setPromptNotice(undefined);
                        void refreshAll();
                      });
                    } else {
                      setPromptInfo(undefined);
                    }
                  }}
                >
                  <X size={13} />
                  {t('取消等待', 'Cancel')}
                </button>
              </div>
              <textarea readOnly value={promptInfo.prompt} onFocus={(e) => e.currentTarget.select()} />
            </div>
          )}
        </article>
      </section>
    </div>
  );
}
