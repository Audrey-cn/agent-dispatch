import { useEffect, useState } from 'react';
import type { UpdateState } from './api/client';

// The main process owns transfers, queue and readiness, even while the deck is hidden.
export function useSoftwareUpdate(update: UpdateState | null) {
  const desktop = typeof window === 'undefined' ? undefined : window.dispatchDesktop;
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => setError(''), [update?.latest, update?.transfer, update?.ready]);
  const failure = error || (update?.transfer === 'failed' ? 'download' : '');
  const phase = failure
    ? 'failed'
    : update?.installFailed
      ? 'installFailed'
      : update?.installing
        ? 'installing'
        : update?.queued
          ? 'queued'
          : update?.ready
            ? 'ready'
            : (update?.transfer ?? 'idle');
  const busyUpdate = busy || phase === 'downloading' || phase === 'installing';

  async function act(op: 'check' | 'get' | 'cancel') {
    if (!desktop || busyUpdate) return;
    setBusy(true);
    setError('');
    try {
      if (op === 'check') {
        const info = await desktop.checkUpdate!();
        if ('error' in info) setError(info.error);
      } else if (op === 'cancel') await desktop.cancelUpdate!();
      else if (update?.available) {
        // Finishing a download never authorizes starting a process.
        if (update.ready) await desktop.installUpdate!(update.latest);
        else await desktop.downloadUpdate!(update.latest);
      }
    } catch {
      setError(op === 'check' ? 'check' : 'download');
    } finally {
      setBusy(false);
    }
  }
  return {
    update,
    phase,
    failure,
    busyUpdate,
    busy,
    checkUpdate: () => act('check'),
    getUpdate: () => act('get'),
    cancelUpdate: () => act('cancel'),
  };
}
