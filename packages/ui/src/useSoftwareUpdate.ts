import { useState } from 'react';
import type { UpdateState } from './api/client';

type UpdateFailure = { snapshot: UpdateState | null; kind: string };

// A successful check can publish the same version and transfer state again.
// An error belongs only to the snapshot that prompted the action.
export function updateFeedback(update: UpdateState | null, error?: UpdateFailure) {
  const failure = error && error.snapshot === update ? error.kind : update?.transfer === 'failed' ? 'download' : '';
  const installIssue = !update?.queued && !update?.installing && (update?.installFailed || failure === 'install');
  const noticeKey = update?.available ? update.latest + (installIssue ? '-failed' : '') : '';
  let phase = update?.transfer ?? 'idle';
  if (failure) phase = 'failed';
  else if (update?.installing) phase = 'installing';
  else if (update?.queued) phase = 'queued';
  else if (installIssue) phase = 'installFailed';
  else if (update?.ready) phase = 'ready';
  return { failure, phase, installIssue, noticeKey };
}

// The main process owns transfers, queue and readiness, even while the deck is hidden.
export function useSoftwareUpdate(update: UpdateState | null) {
  const desktop = typeof window === 'undefined' ? undefined : window.dispatchDesktop;
  const [error, setError] = useState<UpdateFailure>();
  const [busy, setBusy] = useState(false);
  const busyUpdate = busy || update?.transfer === 'downloading' || !!update?.installing;

  async function act(op: 'check' | 'get' | 'cancel') {
    if (!desktop || busyUpdate) return;
    setBusy(true);
    setError(undefined);
    try {
      if (op === 'check') {
        const info = await desktop.checkUpdate!();
        if ('error' in info) setError({ snapshot: update, kind: info.error });
      } else if (op === 'cancel') await desktop.cancelUpdate!();
      else if (update?.available) {
        // Finishing a download never authorizes starting a process.
        if (update.ready) await desktop.installUpdate!(update.latest);
        else await desktop.downloadUpdate!(update.latest);
      }
    } catch {
      const kind = op === 'get' ? (update?.ready ? 'install' : 'download') : op;
      setError({ snapshot: update, kind });
    } finally {
      setBusy(false);
    }
  }
  return {
    update,
    ...updateFeedback(update, error),
    busyUpdate,
    busy,
    checkUpdate: () => act('check'),
    getUpdate: () => act('get'),
    cancelUpdate: () => act('cancel'),
  };
}
