import { useEffect, useState } from 'react';
import type { UpdateState } from './api/client';

export function useDesktopSync({
  warn,
  L,
}: {
  warn: (message: string) => void;
  L: (a: string, b: string) => string;
}) {
  const [availableUpdate, setAvailableUpdate] = useState<UpdateState | null>(null);
  const [seenUpdate, setSeenUpdate] = useState('');
  const [skippedUpdate, setSkippedUpdate] = useState<string>('');
  useEffect(() => {
    const desktop = window.dispatchDesktop;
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
      })
      .catch(() => {});
    return desktop.onUpdateAvailable?.((info) => setAvailableUpdate(info));
  }, []);
  const hasPendingUpdate = Boolean(
    availableUpdate?.available &&
    availableUpdate.latest &&
    availableUpdate.latest !== skippedUpdate &&
    !availableUpdate.skipped && (availableUpdate.queued || (availableUpdate.remind !== false &&
      (!availableUpdate.transfer || availableUpdate.transfer === 'failed'))),
  );
  async function skipUpdate() {
    if (!availableUpdate?.latest || !window.dispatchDesktop?.setPrefs) return;
    const ver = availableUpdate.latest;
    try {
      await window.dispatchDesktop.setPrefs({ skippedUpdateVersion: ver });
      setSkippedUpdate(ver);
    } catch {
      warn(L('无法保存更新偏好，请重试。', 'Could not save update preferences. Please retry.'));
    }
  }
  return {
    availableUpdate,
    seenUpdate, setSeenUpdate,
    hasPendingUpdate,
    skipUpdate,
  };
}
