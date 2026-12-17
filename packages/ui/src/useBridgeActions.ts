import { useState, type Dispatch, type SetStateAction } from 'react';
import type { DispatchAdminClient, Takeover } from './api/client';
import type { Page } from './components/Workspace';
import type { RestartReason } from './feedback';
import { fill, type Dict } from './i18n';

export type BridgeChoice = 'apply' | 'restore' | 'official';

export function useBridgeActions({
  client,
  takeover,
  setTakeover,
  setPreview,
  warn,
  notify,
  markRestartNeeded,
  refresh,
  L,
  t,
  requestSettings,
  setPage,
}: {
  client: DispatchAdminClient | null;
  takeover: Takeover | null;
  setTakeover: Dispatch<SetStateAction<Takeover | null>>;
  setPreview: Dispatch<SetStateAction<{ before: unknown; after: unknown } | null>>;
  warn: (message: string) => void;
  notify: (s: string) => void;
  markRestartNeeded: (reason: RestartReason, warning?: string) => void;
  refresh: () => Promise<void>;
  L: (a: string, b: string) => string;
  t: Dict;
  requestSettings: (tab: 'backups' | 'about') => void;
  setPage: Dispatch<SetStateAction<Page>>;
}) {
  const [review, setReview] = useState<{choice: BridgeChoice; snapshot: Takeover}>();
  const decision = review?.choice;
  // A refresh while a dialog is open must not silently approve a different file.
  const setDecision = (choice: BridgeChoice | null) => {
    const snapshot = choice === 'official' ? review?.snapshot ?? takeover : takeover;
    setReview(choice && snapshot ? {choice, snapshot} : undefined);
  };
  const openBackups = () => {
    setDecision(null);
    requestSettings('backups');
    setPage('settings');
  };
  const [switching, setSwitching] = useState(false);
  const [prior, setPrior] = useState('');
  const bridged = takeover?.status === 'bridged';
  const drift = takeover?.status === 'external_drift';
  const restore = async (source: string, disableAuto = false) => {
    try {
      if (!client) return;
      const original = review?.snapshot ?? takeover;
      if (!original) return;
      const result = await client.restore(source, original.currentSha256 ?? 'missing');
      let prefsFailed = false;
      if (source === 'official' ? disableAuto : !['previous', 'preserve'].includes(source) && result.status !== 'bridged') {
        try {
          const prefs = await window.dispatchDesktop?.setPrefs?.({autoTakeoverOnLaunch:false});
          prefsFailed = prefs?.autoTakeoverOnLaunch !== false;
        } catch { prefsFailed = true; }
      }
      setTakeover(result);
      setPreview(await client.preview().catch(() => null));

      void window.dispatchDesktop?.routesChanged?.();
      const warning = prefsFailed ? L('启动时自动接管未关闭，请在「设置 → 通用」关闭。','Turn off automatic bridging in Settings → General.') : '';
      if (client.changedAntigravity(result)) markRestartNeeded(source === 'official' ? 'direct' : 'restore', warning);
      else if (warning) warn(warning);
      else notify(L('配置已是最新', 'Settings are already up to date'));
    } catch (e) {
      if (e instanceof Error && e.message === '423') {
        warn(L('Antigravity 正在请求模型，请等当前请求结束后再试。','Wait for the active Antigravity request to finish, then try again.'));
        return;
      }
      if (e instanceof Error && e.message === '409') {
        await refresh();
        warn(L('配置又有变化，未恢复。请重新核对。','The file changed again. Review it before restoring.'));
        return;
      }
      warn(
        fill(t.shell.toast.restoreFailed, {
          e: e instanceof Error ? e.message : String(e),
        }),
      );
    }
  };
  const apply = async () => {
    try {
      if (!client) return;
      const result = await client.apply((review?.snapshot ?? takeover)?.currentSha256 ?? 'missing');
      setTakeover(result);
      setPreview(await client.preview().catch(() => null));
      void window.dispatchDesktop?.routesChanged?.();
      if (client.changedAntigravity(result)) markRestartNeeded('apply');
      else notify(L('配置已是最新', 'Settings are already up to date'));
    } catch (e) {
      if (e instanceof Error && e.message === '423') {
        warn(L('Antigravity 正在请求模型，请等当前请求结束后再试。','Wait for the active Antigravity request to finish, then try again.'));
        return;
      }
      if(e instanceof Error&&e.message==='409'){
        await refresh();
        warn(L('外部配置再次变化，请核对后重试。','Configuration changed again. Review it and retry.'));
        return;
      }
      warn(
        fill(t.shell.toast.takeoverFailed, {
          e: e instanceof Error ? e.message : String(e),
        }),
      );
    }
  };
  const requestBridge = async () => {
    if (!client || !takeover || switching || takeover.configInvalid) return;
    if (!bridged) {
      setDecision('apply');
      return;
    }
    setPrior('');
    setDecision('restore');
    try {
      const preview = await client.preview('previous');
      if ((preview.after as {configExists?:boolean}).configExists === false) {
        setPrior(L('原先没有文件，仅移除 Dispatch 新建且未被改动的配置', 'No prior file. Remove only the unchanged file created by Dispatch.'));
        return;
      }
      const g = (preview.after as { gateway?: { enabled?: boolean; url?: string } }).gateway;
      setPrior(
        g?.enabled
          ? g.url
            ? new URL(g.url).host
            : L('外部网关', 'External gateway')
          : L('官方直连', 'Official direct'),
      );
    } catch {
      setPrior('');
    }
  };
  const confirmMode = async (source?: string, disableAuto = false) => {
    setSwitching(true);
    setDecision(null);
    try {
      if (source) await restore(source, disableAuto);
      else await apply();
    } finally {
      setSwitching(false);
    }
  };
  return {
    review,
    decision,
    setDecision,
    openBackups,
    switching,
    prior,
    bridged,
    drift,
    restore,
    apply,
    requestBridge,
    confirmMode,
  };
}
