import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, CircleAlert, LoaderCircle, Play, RotateCw } from 'lucide-react';
import type { DispatchAdminClient } from '../api/client';
import type { RestartReason } from '../feedback';
import { useLang } from '../i18n';
import { Prompt } from './Workspace';

type Runtime = { running: boolean | null; busy: boolean };
type Props = {
  client: DispatchAdminClient;
  reasons: RestartReason[];
  manual: boolean;
  warning?: string;
  later: () => void;
  complete: (message: string) => void;
};

export function RestartPrompt({ client, reasons, manual, warning, later, complete }: Props) {
  const zh = useLang() === 'zh';
  const l = (a: string, b: string) => zh ? a : b;
  const [state, setState] = useState<Runtime>();
  const [working, setWorking] = useState(false);
  const [failed, setFailed] = useState(false);
  const lock = useRef(false);
  useEffect(() => {
    if (manual || working) return;
    let live = true;
    let timer: number | undefined;
    const read = async () => {
      const next = await client.antigravityRuntime().catch(() => ({ running: null, busy: false }));
      if (!live) return;
      setState(next);
      if (next.busy) timer = window.setTimeout(read, 1500);
    };
    void read();
    return () => { live = false; window.clearTimeout(timer); };
  }, [client, manual, working]);

  const byHand = manual || state?.running === null;
  const open = state?.running === false;
  const busy = state?.busy;
  const titles: Record<RestartReason, string> = {
    apply: l('接管配置已写入', 'Bridge settings saved'),
    direct: l('官方直连配置已恢复', 'Direct connection settings restored'),
    restore: l('客户端配置已恢复', 'Client settings restored'),
    routes: l('模型列表已更新', 'Model list updated'),
    mcp: l('生图设置已更新', 'Image settings updated'),
  };
  const title = reasons.length ? titles[reasons[reasons.length - 1]!] : l('重启 Antigravity？', 'Restart Antigravity?');
  const run = async () => {
    if (lock.current || !state || byHand || busy) return;
    lock.current = true;
    setWorking(true);
    setFailed(false);
    try {
      const res = await client.restartAntigravity(open);
      if (res.simulated) complete(l('已模拟重启', 'Restart simulated'));
      else if (res.restarted) complete(l('Antigravity 已重启', 'Antigravity restarted'));
      else if (res.opened) complete(l('Antigravity 已打开', 'Antigravity opened'));
      else if (res.busy) setState({ ...state, busy: true });
      else setFailed(true);
    } catch { setFailed(true); }
    finally { setWorking(false); lock.current = false; }
  };
  const Icon = working ? LoaderCircle : failed ? CircleAlert : open ? Play : RotateCw;
  return <Prompt title={title} close={() => open ? complete('') : later()} dismissible={!working}>
    <div className="restart-step" data-restart="step" role={failed ? 'alert' : 'status'}>
      <span className="restart-symbol" data-failed={failed}><Icon size={19} /></span>
      <div>
        <strong>{working
          ? open ? l('正在打开 Antigravity…', 'Opening Antigravity…') : l('正在重启 Antigravity…', 'Restarting Antigravity…')
          : failed ? l('未能确认 Antigravity 已启动', 'Could not confirm Antigravity started')
          : byHand ? l('请手动重启 Antigravity', 'Restart Antigravity manually')
          : !state ? l('正在检查 Antigravity…', 'Checking Antigravity…')
          : open ? l('下次打开 Antigravity 时生效', 'Applies when you open Antigravity')
          : l('重启 Antigravity 后生效', 'Restart Antigravity to apply')}</strong>
        {!working && <small>{failed
          ? l('请检查是否有未保存的工作。可以重试，或手动退出后重新打开。', 'Check for unsaved work. Retry or quit and reopen the app manually.')
          : byHand ? l('保存工作后，完全退出再重新打开。若尚未运行，直接打开即可。', 'Save your work, then quit and reopen the app. If closed, just open it.')
          : open ? l('客户端当前未运行。', 'The app is currently closed.')
          : state && l('请先保存工作。重启可能中断正在运行的任务。', 'Save your work first. Restarting may interrupt active tasks.')}</small>}
      </div>
    </div>
    {busy && !working && <p role="status" data-restart="busy">{l('网关正在处理请求。结束后可点击按钮，不会自动重启。', 'Wait for active requests to finish. The app will not restart automatically.')}</p>}
    {warning && <p className="bridge-auto-note" role="alert">{warning}</p>}
    <div className="bridge-choices">
      <button className="secondary-button restart-later" disabled={working} onClick={() => open ? complete('') : later()}>
        {open ? l('完成', 'Done') : reasons.length ? l('稍后', 'Later') : l('取消', 'Cancel')}
      </button>
      {byHand ? <button className="primary-button" data-restart="ack" onClick={() => complete('')}>
        <CheckCircle2 size={15}/>{l('知道了', 'Got it')}
      </button> : <button className="primary-button confirm-restart" disabled={working || !state || busy} onClick={() => void run()}>
        {open ? l('打开 Antigravity', 'Open Antigravity') : failed ? l('重试', 'Retry') : l('重启 Antigravity', 'Restart Antigravity')}
      </button>}
    </div>
  </Prompt>;
}
