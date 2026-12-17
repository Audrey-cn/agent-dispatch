import { useEffect, useState } from 'react';
import { ArrowRight, ChevronRight, History, Undo2 } from 'lucide-react';
import type { Takeover } from '../api/client';
import { gatewayHost } from '../gateway-state';
import { useLang } from '../i18n';
import { Prompt } from './Workspace';

export function RestoreDirectEntry({open}: {open: () => void}) {
  const zh = useLang() === 'zh';
  return <button type="button" className="bridge-direct-entry" data-bridge="direct" aria-haspopup="dialog" onClick={open}>
    <Undo2 aria-hidden="true" size={17}/>
    <span><strong>{zh ? '恢复官方直连' : 'Restore direct connection'}</strong>
      <small>{zh ? '停用自定义网关，使用 Antigravity 账号' : 'Use your Antigravity account without a custom gateway'}</small>
    </span>
    <ChevronRight aria-hidden="true" size={16}/>
  </button>;
}

export function RestoreDirect({snapshot, cancel, backups, confirm}: {
  snapshot: Takeover;
  cancel: () => void;
  backups: () => void;
  confirm: (disableAuto: boolean) => void;
}) {
  const zh = useLang() === 'zh';
  const t = (cn: string, en: string) => zh ? cn : en;
  const [auto, setAuto] = useState<boolean>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let current = true;
    const desktop = window.dispatchDesktop;
    if (!desktop?.getPrefs) setAuto(false);
    else void desktop.getPrefs().then(prefs => {
      if (current) setAuto(prefs.autoTakeoverOnLaunch === true);
    }, () => { if (current) setFailed(true); });
    return () => { current = false; };
  }, []);
  return <Prompt title={t('恢复官方直连？','Restore direct connection?')} close={cancel}>
    <div className="bridge-direct-target" data-bridge="direct-target">
      <code>{gatewayHost(snapshot) || t('当前配置','Current settings')}</code>
      <ArrowRight size={15} aria-hidden="true"/>
      <strong>{t('官方直连','Direct')}</strong>
    </div>
    <p>{t('Dispatch 会先备份当前配置，再移除自定义网关和模型设置。其他设置保持不变。','Dispatch will back up the current file and remove the custom gateway and model settings. Other settings will stay in place.')}</p>
    <p>{t('重启 Antigravity 后生效。如需登录或切换账号，请在 Antigravity 中操作。','Restart Antigravity to apply. Sign in or switch accounts in Antigravity if needed.')}</p>
    {auto && <p className="bridge-auto-note" data-bridge="auto-note">
      {t('同时关闭「启动时自动接管」，避免下次启动 Dispatch 时再次接管。','This will also turn off automatic bridging at startup so Dispatch stays disconnected.')}
    </p>}
    {failed && <p role="alert">{t('无法核对自动接管设置，请关闭后重试。','Cannot check startup settings. Close and try again.')}</p>}
    <div className="bridge-choices">
      <button type="button" className="text-button bridge-backups" data-bridge="backups" onClick={backups}>
        <History size={14}/>{t('历史备份','Backups')}
      </button>
      <button type="button" className="secondary-button" data-bridge="cancel-direct" onClick={cancel}>{t('取消','Cancel')}</button>
      <button type="button" className="primary-button" data-bridge="confirm-direct"
        disabled={auto === undefined} onClick={() => auto !== undefined && confirm(auto)}>
        {t('恢复直连','Restore direct')}
      </button>
    </div>
  </Prompt>;
}
