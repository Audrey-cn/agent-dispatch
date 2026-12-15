import { useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import type { UpdateState } from './api/client';
import type { Page } from './components/Workspace';

export function useDesktopSync({
  desk,
  setPage,
  warn,
  L,
}: {
  desk: boolean;
  setPage: Dispatch<SetStateAction<Page>>;
  warn: (message: string) => void;
  L: (a: string, b: string) => string;
}) {
  const [poolSyncError, setPoolSyncError] = useState<string | null>(null);
  const [availableUpdate, setAvailableUpdate] = useState<UpdateState | null>(null);
  const [seenUpdate, setSeenUpdate] = useState('');
  const [skippedUpdate, setSkippedUpdate] = useState<string>('');
  useEffect(() => {
    const desktop = window.mirageDesktop;
    if (!desktop) return;
    void desktop
      .getUpdateState?.()
      .then((info) => {
        if (info) setAvailableUpdate(info);
      })
      .catch(() => {});
    void desktop
      .getPrefs?.()
      .then((p) => {
        if (p?.skippedUpdateVersion) setSkippedUpdate(p.skippedUpdateVersion);
        if (p?.startPage === 'home' && desk) {
          localStorage.setItem('mirage-start-page', 'home');
          setPage((cur) => (cur === 'ecosystem' || cur === 'home' ? 'home' : cur));
        } else if (p?.startPage === 'ecosystem' && desktop.agents) {
          localStorage.setItem('mirage-start-page', 'ecosystem');
          setPage((cur) => (cur === 'ecosystem' || cur === 'home' ? 'ecosystem' : cur));
        }
      })
      .catch(() => {});
    return desktop.onUpdateAvailable?.((info) => setAvailableUpdate(info));
  }, []);
  useEffect(() => {
    const d = window.mirageDesktop;
    if (!d) return;
    void d.getPoolSyncError?.().then(setPoolSyncError).catch(() => {});
    return d.onPoolSyncError?.(setPoolSyncError);
  }, []);
  const hasPendingUpdate = Boolean(
    availableUpdate?.available &&
    availableUpdate.latest &&
    availableUpdate.latest !== skippedUpdate &&
    !availableUpdate.skipped && (availableUpdate.queued || (availableUpdate.remind !== false &&
      (!availableUpdate.transfer || availableUpdate.transfer === 'failed'))),
  );
  async function skipUpdate() {
    if (!availableUpdate?.latest || !window.mirageDesktop?.setPrefs) return;
    const ver = availableUpdate.latest;
    try {
      await window.mirageDesktop.setPrefs({ skippedUpdateVersion: ver });
      setSkippedUpdate(ver);
    } catch {
      warn(L('无法保存更新偏好，请重试。', 'Could not save update preferences. Please retry.'));
    }
  }
  return {
    poolSyncError, setPoolSyncError,
    availableUpdate,
    seenUpdate, setSeenUpdate,
    hasPendingUpdate,
    skipUpdate,
  };
}
