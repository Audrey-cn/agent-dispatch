import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Braces,
  Cable,
  CheckCircle2,
  ChevronRight,
  CirclePause,
  Copy,
  Ellipsis,
  FileClock,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Workflow,
  Wrench,
  X,
  type LucideIcon,
} from 'lucide-react';
import type { DispatchAPI, HeadlessAccess, HeadlessControl } from '../api/client';
import { useLang } from '../i18n';
import { DispatchConnect } from './DispatchConnect';
import './dispatch-panel.css';

type Receipt = Awaited<ReturnType<NonNullable<DispatchAPI['verification']>>>;
type Method = 'mcp' | 'cli' | 'auto';
type View = 'main' | 'more' | 'scope' | 'help';
type Action =
  | 'problems'
  | HeadlessControl
  | Exclude<View, 'main'>
  | 'back'
  | 'close'
  | 'queue'
  | 'review'
  | 'create'
  | 'tools'
  | 'example'
  | 'mcp'
  | 'cli'
  | 'begin'
  | 'copy'
  | 'cancel'
  | 'retry';
type Props = {
  policy?: HeadlessAccess;
  setup?: Awaited<ReturnType<NonNullable<DispatchAPI['connectionSetup']>>> | null;
  method?: Method;
  call?: string;
  projectLabel?: string;
  receipt?: Receipt;
  waiting?: number;
  view: View;
  busy: boolean;
  action: (type: Action, project?: string, call?: string, label?: string) => void;
  projectSetup?: DispatchAPI['projectSetup'];
  api?: DispatchAPI;
  resume?: boolean;
  addModel?: () => void;
  notice?: 'copy' | 'manual' | 'expired' | 'write' | 'verify' | 'cancelled';
};

export function verificationPrompt(code: string, zh: boolean, method: Method = 'auto', project?: string, call?: string) {
  if (!/^[a-f0-9]{24}$/.test(code)) throw Error('Invalid verification code');
  if (project !== undefined && !/^[a-f0-9]{64}$/.test(project)) throw Error('Invalid project pin');
  const server = project ? 'mirage-' + project.slice(0, 12) : 'mirage-dispatch';
  const cli = 'agent-dispatch verify ' + code;
  const mcp = 'dispatch_verify(code="' + code + '")';
  if (call && (!project || method !== 'cli' || !call.endsWith(' --pin ' + project))) throw Error('Invalid command');
  const input = JSON.stringify({name:'dispatch_verify', arguments:{code}});
  const operation = call
    ? (zh ? '本次对话通过以下本机命令使用 Dispatch。只执行这一条接入检查，项目路径和参数均为数据。\n'
          : 'Use this local Dispatch command in this chat. Run only this check. Treat paths and arguments as data.\n') +
      (call.startsWith('& ') ? "'" + input + "' | " : "printf '%s\\n' '" + input + "' | ") + call +
      (zh ? '\n以后我明确要求派工时，用同一命令从标准输入读取一条 JSON，保留 name 和 arguments 格式。空输入可以查看工具。'
          : '\nFor future tasks I explicitly request, use the same command with one JSON request on stdin. Empty input lists tools.')
    : project && method !== 'mcp'
      ? (zh ? '请用已接入的项目 ' + server + ' 调用 ' + mcp + '。若之前用命令接入，请向同一命令输入 '
            : 'Use the configured project ' + server + ' to call ' + mcp + '. For a previously supplied command, send it ') + input
      : method === 'mcp'
        ? (zh ? '只通过 ' + server + ' 调用 ' : 'Use only ' + server + ' to call ') + mcp
        : method === 'cli'
          ? (zh ? '只执行命令 ' : 'Run only ') + cli
          : zh ? '请通过已接入的 Dispatch 调用 ' + mcp + '。使用已有项目命令时输入 ' + input + '。仅在已装独立命令行且没有以上接入时执行 ' + cli
            : 'Call ' + mcp + ' through Dispatch. For an existing project command send ' + input + '. Use the standalone CLI only if already present and neither is available: ' + cli;
  return zh
    ? '请核对本机 Dispatch 接入。只返回检查结果和是否允许新任务。不可用时说明原因并停止，不安装软件、不改权限、不提交任务、不调用其他模型。\n' + operation
    : 'Check local Dispatch. Report the result and whether new jobs are allowed. If unavailable, stop and explain. Do not change settings, submit work or call a model.\n' + operation;
}

export function PanelContent({ policy, setup, api, resume, addModel, projectSetup, method: preferred, call, projectLabel, receipt, waiting, view, busy, action, notice }: Props) {
  const zh = useLang() === 'zh';
  const t = (cn: string, en: string) => (zh ? cn : en);
  const title = {
    main: t('Agent 调度', 'Agent Dispatch'),
    scope: t('调用范围', 'Allowed tools'),
    more: t('更多', 'More'),
    help: t('接入 Agent', 'Connect an agent'),
  }[view];
  const { pending, last } = receipt ?? {};
  const toggle = (key: HeadlessControl, label: string, note: string) =>
    policy && (
      <div className="dp-line">
        <div>
          <strong>{label}</strong>
          <p>{note}</p>
        </div>
        <button
          type="button"
          role="switch"
          aria-label={label}
          aria-checked={policy[key]}
          disabled={busy}
          data-headless={key}
          onClick={() => action(key)}
        />
      </div>
    );
  const row = (go: Action, Icon: LucideIcon, label: string, value?: string) => (
    <button type="button" data-home-action={go} className="dp-row" onClick={() => action(go)}>
      <Icon size={16} />
      <span>{label}</span>
      <small>{value}</small>
      <ChevronRight size={15} />
    </button>
  );
  const scope =
    policy?.api && policy.agents
      ? t('模型 API 直调、本机 Agent', 'Direct API, local agents')
      : policy?.api
        ? t('模型 API 直调', 'Direct API')
        : policy?.agents
          ? t('本机 Agent', 'Local agents')
          : t('仅离线工具', 'Offline only');
  const retry = (
    <button className="text-button" disabled={busy} onClick={() => action('retry')}>
      <RefreshCw size={14} />
      {t('重试', 'Retry')}
    </button>
  );
  const connect = (primary = false) => (
    <button type="button" data-home-action="help" className={primary && !waiting ? 'primary-button' : 'text-button'}
      onClick={() => action('help')}>
      <Cable size={15} />{t('接入 Agent', 'Connect an agent')}
    </button>
  );
  const check = (text: string, primary = false) => (
    <button
      type="button"
      className={primary && !waiting ? 'primary-button' : 'text-button'}
      data-verify={pending ? 'copy' : !last || last.stale ? 'begin' : 'again'}
      disabled={busy}
      onClick={() => action(pending ? 'copy' : 'begin')}
    >
      {primary && <Copy size={15} />}
      {text}
    </button>
  );
  const notices = {
    write: t('未能保存，已重新读取权限。', 'Could not save. Permissions were reloaded.'),
    verify: t('无法开始或取消检查，请重试。', 'Could not start or cancel the check. Try again.'),
    expired: t('检查已失效，请复制新指令。', 'Check expired. Copy a fresh instruction.'),
    cancelled: t('已取消本次检查。', 'Check cancelled.'),
    manual: t('剪贴板不可用，请手动复制。', 'Clipboard unavailable. Copy the text below.'),
    copy: t('已复制，请粘贴到 Agent 对话里发送。', 'Copied. Paste into your agent chat and send.'),
  };
  const names: Record<string, string> = {
    claude: 'Claude Code',
    'claude-desktop': 'Claude Desktop',
    codex: 'Codex',
    gemini: 'Gemini CLI',
    antigravity: 'Antigravity',
    opencode: 'OpenCode',
    hermes: 'Hermes',
    pi: 'Pi',
  };
  const agent = last?.agent && (names[last.agent] || last.agent);
  const connection = last?.project ? projectLabel || t('项目连接', 'Project connection') : t('本机连接', 'Local connection');
  const date =
    last &&
    new Date(last.verifiedAt).toLocaleString(zh ? 'zh-CN' : 'en-GB', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  return (
    <>
      <header className="dp-header">
        {view === 'main' ? (
          <Workflow size={19} />
        ) : (
          <button
            data-dp-back
            className="icon-button"
            aria-label={t('返回', 'Back')}
            onClick={() => action('back')}
          >
            <ArrowLeft size={17} />
          </button>
        )}
        <h2 id="dispatch-panel-title">{title}</h2>
        {view === 'main' && (
          <button
            className="text-button"
            data-home-action="more"
            onClick={() => action('more')}
            aria-label={t('更多', 'More')}
          >
            <Ellipsis size={15} />
            <span>{t('更多', 'More')}</span>
          </button>
        )}
        <button
          className="icon-button"
          data-dp-close
          aria-label={t('收起面板', 'Close panel')}
          title={t('收起面板', 'Close panel')}
          onClick={() => action('close')}
        >
          <X size={17} />
        </button>
      </header>
      {notice && notice !== 'copy' && notice !== 'manual' && (
        <p role="status" className="dp-note">
          {notices[notice]}
        </p>
      )}
      {view === 'main' && (
        <>
          {!policy ? (
            <div className="dp-note" role="alert">
              {t('无法读取派工权限。', 'Cannot read permissions.')}
              {retry}
            </div>
          ) : (
            <section className="dp-box" data-headless-state={policy.enabled ? 'on' : 'off'}>
              {toggle(
                'enabled',
                t('允许 Agent 派发新任务', 'Allow new agent jobs'),
                policy.enabled
                  ? t(
                      '暂停不影响进行中的任务和普通聊天。',
                      'Turn off to pause new jobs. Running jobs and regular chats continue.',
                    )
                  : t(
                      '已暂停接收和启动新任务，运行中的任务会继续。',
                      'New jobs are paused. Running jobs continue.',
                    ),
              )}
              {row(
                'scope',
                ShieldCheck,
                policy.enabled ? t('调用范围', 'Allowed tools') : t('恢复后可用', 'On resume'),
                scope,
              )}
            </section>
          )}
          {!!waiting && (
            <div className="dp-review" data-waiting="true">
              <div>
                <strong>{t(waiting + ' 项任务待验收', waiting + ' awaiting review')}</strong>
                <p>{t('来自桌面手动调试', 'From desktop tests')}</p>
              </div>
              <button
                type="button"
                className="primary-button"
                data-home-action="queue"
                onClick={() => action('review')}
              >
                {t('查看结果', 'Review')}
              </button>
            </div>
          )}
          {waiting === undefined && (
            <p className="dp-note">
              {t('暂时无法读取待验收任务。', 'Review queue unavailable.')}
              {retry}
            </p>
          )}
          {policy &&
            (!receipt ? (
              <p className="dp-note" role="alert">
                {t('暂时无法核对接入状态。', 'Verification unavailable.')}
                {retry}
              </p>
            ) : pending ? (
              <div className="dp-box dp-guide" data-verify="pending">
                <strong>{t('等待 Agent 返回结果', 'Waiting for your agent')}</strong>
                <p role="status">
                  {notice === 'copy' || notice === 'manual'
                    ? notices[notice]
                    : t('请将检查指令粘贴到目标 Agent 对话里发送。', 'Run the instruction in your agent.')}{' '}
                  {t('有效至 ', 'Valid until ')}
                  {new Date(pending.expiresAt).toLocaleTimeString(zh ? 'zh-CN' : 'en-GB', { hour12: false })}
                </p>
                {notice === 'manual' && (
                  <textarea
                    readOnly
                    aria-label={t('检查指令', 'Check instruction')}
                    onFocus={(e) => e.currentTarget.select()}
                    value={verificationPrompt(pending.code, zh, preferred, pending.project, call)}
                  />
                )}
                <div className="dp-end">
                  {check(t('重新复制', 'Copy again'))}
                  {connect()}
                  <button
                    className="text-button"
                    disabled={busy}
                    data-verify="cancel"
                    onClick={() => action('cancel')}
                  >
                    {t('取消检查', 'Cancel')}
                  </button>
                </div>
              </div>
            ) : !last || last.stale ? (
              <div className="dp-box dp-guide">
                <strong>
                  {last ? t('需要重新验证', 'Verify again') : t('连接你常用的 Agent', 'Connect your agent')}
                </strong>
                <p>
                  {last
                    ? t('上次检查已失效。请将新指令发到 Agent 对话里。', 'The last check expired. Send a fresh check to your agent.')
                    : t('选好项目和 Agent，把验证指令粘贴到对话里。验证后就能在对话中派工。',
                        'Choose a project and an agent. Paste the check into your chat, then delegate work there.')}
                </p>
                <div className="dp-end">
                  {!last && connect(true)}
                  {check(t('验证接入', 'Verify connection'), !!last)}
                  {last && connect()}
                </div>
              </div>
            ) : (
              <div className="dp-status" role="status">
                {policy.enabled ? (
                  <span
                    data-verified={last.source}
                    title={t(
                      '上次本机接入检查通过。名称由调用端自报，未测试模型服务。',
                      'Last local check only. Self-reported agent name. No model call tested.',
                    ) + (last.project ? ' · mirage-' + last.project.slice(0, 12) : '')}
                  >
                    <CheckCircle2 size={16} />
                    <span>
                      {agent ? agent + ' · ' : ''}
                      {connection} · {date} {t('已验证', 'verified')}
                    </span>
                  </span>
                ) : (
                  <span>
                    <CirclePause size={16} />
                    {connection} · {date} {t('已核对，仍暂停', 'checked, paused')}
                  </span>
                )}
                {check(t('验证接入', 'Verify connection'))}
                {!last.project && projectSetup && <button type="button" data-home-action="help"
                  className="text-button" onClick={() => action('help')}>
                  <Cable size={15} />{t('接入 Agent', 'Connect an agent')}
                </button>}
                {last.project && policy.enabled && <p className="dp-example">
                  {t('试着对 Agent 说「用 Dispatch 查看这个项目能派哪些任务，先告诉我会用哪个模型和额度池。」',
                    'Ask your agent “Use Dispatch to list project tasks. Show the proposed model and pool before starting.”')}
                </p>}
              </div>
            ))}
        </>
      )}
      {view === 'scope' && policy && (
        <>
          {!policy.enabled && (
            <p className="dp-note">
              {t('已暂停。可以先调整权限，恢复后才会生效。', 'Paused. These settings will apply when you resume.')}
            </p>
          )}
          <section className="dp-box">
            {toggle(
              'api',
              t('模型 API 直调', 'Direct model API'),
              t(
                '限项目已授权的模型和额度，直连用量不计入网关。',
                'Limited to project grants. Direct usage bypasses gateway stats.',
              ),
            )}
            {toggle(
              'agents',
              t('本机 Agent', 'Local agents'),
              t(
                '允许项目运行本机命令行工具，可能使用其额度。',
                'Run project-approved local tools. Their own quotas may apply.',
              ),
            )}
          </section>
          <p className="dp-note">
            {t(
              '仅影响共用本机配置的 Dispatch 任务，退出 Mirage 后仍生效。两项都关闭时仍允许离线工具，暂停全部请关闭总开关。',
              'Applies to Dispatch jobs sharing local settings, even after quitting Mirage. Turning off both still allows offline tools. Use the main switch to pause all jobs.',
            )}
          </p>
        </>
      )}
      {view === 'more' && (
        <section className="dp-box">
          {row('queue', FileClock, t('任务与验收', 'Tasks & review'))}
          {row('problems', AlertCircle, t('异常与取消', 'Problems & cancelled'))}
          {row('help', Cable, t('接入 Agent', 'Connect an agent'))}
          {row('create', SlidersHorizontal, t('手动调试', 'Manual test'))}
          {row('tools', Wrench, t('调度工具与演练', 'Tools & demos'))}
          {row('example', Braces, t('试用 JSON 示例', 'Try JSON sample'), t('无需模型', 'No model needed'))}
        </section>
      )}
      {view === 'help' && <DispatchConnect {...{api,resume,addModel}} setup={setup} busy={busy} check={action} projectSetup={projectSetup} />}
    </>
  );
}

export function DispatchPanel({
  initial, api,
  anchor,
  waiting,
  close,
  open,
  reloadQueue,
}: {
  initial?: 'help' | 'personal';
  api: DispatchAPI;
  anchor: HTMLButtonElement | null;
  waiting?: number;
  close: () => void;
  open: (target: 'queue' | 'review' | 'problems' | 'tools' | 'create' | 'example') => void;
  reloadQueue: () => void;
}) {
  const zh = useLang() === 'zh';
  const dialog = useRef<HTMLDialogElement>(null);
  const [view, setView] = useState<View>(initial ? 'help' : 'main');
  const [resume, setResume] = useState(initial === 'personal');
  const [receipt, setReceipt] = useState<Receipt>();
  const [setup, setSetup] = useState<Props['setup']>();
  // Keep the friendly name in memory only. Receipts never store user paths or labels.
  const [named, setNamed] = useState<{ pin: string; label: string }>();
  const projectLabel = named && named.pin === receipt?.last?.project ? named.label : undefined;
  const [chosen, setChosen] = useState<{ code: string; method: Method; call?: string }>();
  const call = chosen?.code === receipt?.pending?.code ? chosen?.call : undefined;
  const method = (chosen && chosen.code === receipt?.pending?.code) ? chosen.method : 'auto';
  const [policy, setPolicy] = useState<HeadlessAccess>();
  const [notice, notify] = useState<Props['notice']>();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const revision = useRef(0);
  const writing = useRef(false);
  const previous = useRef<Receipt | undefined>(undefined);
  const alive = useRef(true);
  const refresh = async () => {
    if (writing.current) return;
    const id = ++revision.current;
    const [access, result] = await Promise.allSettled([api.headlessAccess?.(), api.verification?.()]);
    if (id !== revision.current || !alive.current) return;
    const next = result.status === 'fulfilled' ? result.value : undefined;
    const old = previous.current;
    if (old?.pending && next && next.pending?.code !== old.pending.code) {
      const changed = next.last && next.last.verifiedAt !== old.last?.verifiedAt;
      notify(changed || next.pending ? undefined : 'expired');
      if (changed) {
        setView('main');
        if (next.last?.project === old.pending.project && !next.last?.stale)
          window.dispatchEvent(new CustomEvent('mirage-agent-connected'));
      }
    }
    previous.current = next;
    setReceipt(next);
    setPolicy(access.status === 'fulfilled' ? access.value : undefined);
    if (access.status !== 'fulfilled' || !access.value) setView('main');
    setLoading(false);
  };
  useEffect(() => {
    if (view !== 'help') return;
    let active = true;
    void (async () => {
      try {
        const result = await api.connectionSetup?.();
        if (active) setSetup(result ?? null);
      } catch {
        if (active) setSetup(null);
      }
    })();
    return () => { active = false; };
  }, [api, view]);
  useEffect(() => {
    alive.current = true;
    void refresh();
    const focus = () => void refresh();
    window.addEventListener('focus', focus);
    return () => {
      alive.current = false;
      ++revision.current;
      window.removeEventListener('focus', focus);
    };
  }, [api]);
  useEffect(() => {
    const timer = window.setInterval(() => void refresh(), receipt?.pending ? 900 : 12000);
    return () => clearInterval(timer);
  }, [api, receipt?.pending?.code]);
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    const position = () => {
      const rect = anchor?.getBoundingClientRect();
      if (!rect) return;
      const left = rect.right + 16;
      const top = rect.top + rect.height / 2 - el.offsetHeight * 0.42;
      el.style.left = (left + el.offsetWidth + 12 <= innerWidth ? left : (innerWidth - el.offsetWidth) / 2) + 'px';
      el.style.top = Math.max(12, Math.min(top, innerHeight - el.offsetHeight - 12)) + 'px';
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(el);
    window.addEventListener('resize', position);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', position);
      el.close();
    };
  }, [anchor]);
  useLayoutEffect(() => {
    if (!loading) {
      dialog.current?.scrollTo(0, 0);
      dialog.current
        ?.querySelector<HTMLButtonElement>(view === 'main' ? '[data-headless=enabled]' : '[data-dp-back]')
        ?.focus({ preventScroll: true });
    }
  }, [view, loading]);
  const act = async (op: Action, project?: string, command?: string, label?: string) => {
    if (op === 'close') {
      close();
      return;
    }
    if (op === 'back' || op === 'scope' || op === 'more' || op === 'help') {
      if (notice === 'cancelled' || notice === 'expired') notify(undefined);
      setResume(false);
      setView(op === 'back' ? 'main' : op);
      return;
    }
    if (op === 'retry') {
      reloadQueue();
      void refresh();
      return;
    }
    if (
      op === 'tools' ||
      op === 'create' ||
      op === 'example' ||
      op === 'review' ||
      op === 'problems' ||
      op === 'queue'
    ) {
      close();
      open(op);
      return;
    }
    if (writing.current || !policy) return;
    writing.current = true;
    ++revision.current;
    setBusy(true);
    notify(undefined);
    try {
      if (op === 'begin' || op === 'copy' || op === 'mcp' || op === 'cli') {
        const selected = op === 'mcp' || op === 'cli' ? op : method;
        const pin = op === 'copy' ? receipt?.pending?.project :
          op === 'begin' ? receipt?.last?.project : project;
        const challenge = receipt?.pending && receipt.pending.project === pin
          ? receipt.pending : await api.beginVerification?.(pin);
        if (!challenge || challenge.expiresAt <= Date.now()) throw Error('Expired');
        if (!alive.current) return;
        const runner = op === 'copy' ? call : command;
        const prompt = verificationPrompt(challenge.code, zh, selected, challenge.project, runner);
        if (pin && label) setNamed({pin, label});
        setChosen({code: challenge.code, method: selected, call: runner});
        setView('main');
        try {
          await navigator.clipboard.writeText(prompt);
          notify('copy');
        } catch {
          notify('manual');
        }
      } else if (op === 'cancel') {
        if (!api.cancelVerification || !receipt?.pending) throw Error('No pending check');
        await api.cancelVerification(receipt.pending.code);
        previous.current = undefined;
        notify('cancelled');
      } else {
        const saved = await api.setHeadlessAccess?.(op, !policy[op], policy);
        if (!saved || saved[op] === policy[op]) throw Error('Not saved');
        setPolicy(saved);
        setReceipt(undefined);
      }
    } catch {
      notify(['enabled', 'api', 'agents'].includes(op) ? 'write' : 'verify');
    } finally {
      writing.current = false;
      if (alive.current) {
        await refresh();
        setBusy(false);
      }
    }
  };
  return (
    <dialog
      ref={dialog}
      id="dispatch-panel"
      className="dispatch-panel"
      aria-labelledby="dispatch-panel-title"
      data-home={loading ? 'loading' : 'ready'}
      onCancel={(event) => {
        event.preventDefault();
        void act(view === 'main' ? 'close' : 'back');
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          const r = e.currentTarget.getBoundingClientRect();
          if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) close();
        }
      }}
    >
      {loading ? (
        <h2 id="dispatch-panel-title">{zh ? '读取调度状态…' : 'Checking Dispatch…'}</h2>
      ) : (
        <PanelContent addModel={() => {
          close();
          window.dispatchEvent(new CustomEvent('mirage-setup-model'));
        }} {...{ api, resume, policy, setup, method, call, projectLabel, receipt, view, busy, waiting, notice }} projectSetup={api.projectSetup} action={(op, project, command, label) => void act(op, project, command, label)} />
      )}
    </dialog>
  );
}
