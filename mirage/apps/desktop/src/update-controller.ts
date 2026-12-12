import {
  downloadRelease,
  inspectRelease,
  publishedDigest,
  pruneUpdates,
  restoreUpdate,
  shouldPrefetch,
  verifyDownload,
  type CheckTrace,
  type VerifiedDownload,
} from './updates.js';
import type { DesktopPrefs, UpdateState } from './update-types.js';

type UpdatePreferences = Pick<DesktopPrefs, 'autoCheckUpdates' | 'autoDownload'>;

// Automatic checks include reminders. Ignore the obsolete independent reminder
// flag from older installs, but retain explicit check and download choices.
export function updatePreferences(saved: Partial<UpdatePreferences> = {}): UpdatePreferences {
  return { autoCheckUpdates: saved.autoCheckUpdates !== false, autoDownload: saved.autoDownload !== false };
}

interface Options {
  root: string;
  current: string;
  prefs: () => UpdatePreferences & Pick<DesktopPrefs, 'skippedUpdateVersion'>;
  now: () => number;
  online: () => boolean;
  publish: (state: UpdateState) => void;
  report?: (trace: CheckTrace) => void;
  canReplace: () => Promise<boolean>;
  install: (download: VerifiedDownload) => Promise<'installing' | 'waiting' | 'saved'>;
}

export class UpdateController {
  state?: UpdateState;
  private pending?: VerifiedDownload;
  private trusted = false;
  private restoring?: Promise<void>;
  private active = 0;
  private lastWork: number;
  private retryAt = 0;
  private snoozeUntil = 0;
  private checking?: Promise<UpdateState>;
  private transfer?: { controller: AbortController; background: boolean };

  constructor(private readonly o: Options) {
    this.lastWork = o.now();
  }

  private publish(patch: Partial<UpdateState> = {}) {
    if (!this.state) return;
    const prefs = this.o.prefs();
    const skipped = prefs.skippedUpdateVersion === this.state.latest;
    this.state = {
      ...this.state,
      ...patch,
      active: this.active > 0,
      skipped,
      remind: !this.snoozeUntil && !skipped && prefs.autoCheckUpdates,
    };
    this.o.publish(this.state);
  }

  restore() {
    return (this.restoring ??= this.loadCache().finally(() => {
      this.restoring = undefined;
    }));
  }
  private async loadCache() {
    const cached = await restoreUpdate(this.o.root, this.o.current);
    if (!cached) return;
    this.pending = cached;
    this.state = {
      latest: cached.version,
      available: true,
      ready: true,
      size: cached.size,
      notes: cached.notes,
      manual: !(await this.o.canReplace()),
    };
    this.publish();
  }

  work(active: number) {
    this.lastWork = this.o.now();
    this.active = active;
    if (active && this.transfer?.background) this.transfer.controller.abort();
    if (this.state?.ready && this.state.active !== !!active) this.publish();
  }

  preferencesChanged() {
    const p = this.o.prefs();
    const skipped = p.skippedUpdateVersion === this.state?.latest && !!this.state;
    if (skipped || ((!p.autoDownload || !p.autoCheckUpdates) && this.transfer?.background))
      this.transfer?.controller.abort();
    if (skipped) this.cancel();
    this.publish(!this.state?.ready && !this.transfer ? { transfer: this.plan() } : {});
  }

  private plan() {
    const p = this.o.prefs();
    return this.state?.available &&
      p.autoCheckUpdates &&
      p.autoDownload &&
      p.skippedUpdateVersion !== this.state.latest
      ? ('waiting' as const)
      : undefined;
  }

  async check() {
    if (this.restoring) await this.restoring;
    if (this.transfer || this.state?.installing) return this.state!;
    if (!this.checking)
      this.checking = this.discover().finally(() => {
        this.checking = undefined;
      });
    return this.checking;
  }

  private async discover() {
    const { root, current, report } = this.o;
    const { latest, available, asset, notes } = await inspectRelease(
      current,
      process.platform,
      process.arch,
      !process.env.APPIMAGE,
      report,
    );
    const retained =
      available &&
      this.pending?.version === latest &&
      (!asset?.digest || asset.digest === 'sha256:' + this.pending.digest);
    if (!retained) {
      this.snoozeUntil = 0;
      this.pending = undefined;
      this.trusted = false;
      this.state = { latest, available, notes, size: asset?.size };
      this.retryAt = 0;
      this.publish({ transfer: this.plan() });
    } else {
      if (asset?.digest) this.trusted = true;
      this.publish(notes.zh.length || notes.en.length ? { notes } : {});
    }
    await pruneUpdates(root, available ? latest : undefined).catch(() => {});
    return this.state!;
  }

  later(version: string) {
    if (!this.state?.ready || this.state.latest !== version) return;
    this.snoozeUntil = this.o.now() + 2 * 60 * 60_000;
    this.publish();
  }

  async tick() {
    if (this.snoozeUntil && this.o.now() >= this.snoozeUntil) {
      this.snoozeUntil = 0;
      this.publish();
    }
    const s = this.state;
    if (!s?.available || this.transfer || this.checking || s.installing) return;
    if (s.queued) {
      if (!this.active) await this.confirm(s.latest);
      return;
    }
    if (s.ready || this.o.now() < this.retryAt) return;
    if (
      shouldPrefetch({
        ...this.o.prefs(),
        latest: s.latest,
        available: s.available,
        ready: s.ready,
        active: this.active,
        idleMs: this.o.now() - this.lastWork,
        online: this.o.online(),
      })
    ) {
      await this.download(s.latest, true);
    }
  }

  async download(version: string, background = false) {
    if (this.checking) await this.checking.catch(() => {});
    if (this.transfer || !this.state?.available || version !== this.state.latest || this.state.ready) return;
    const controller = new AbortController();
    this.transfer = { controller, background };
    this.publish({ transfer: 'downloading', installFailed: false });
    let last = -Infinity;
    try {
      const data = await downloadRelease(this.o.current, version, this.o.root, this.o.report, {
        cache: true,
        signal: controller.signal,
        bytesPerSecond: background ? 2 * 1024 * 1024 : undefined,
        onProgress: (bytes, size) => {
          const now = this.o.now();
          if (now - last >= 300 || bytes === size) {
            last = now;
            this.publish({ bytes, size });
          }
        },
      });
      const manual = !(await this.o.canReplace());
      this.pending = data;
      this.trusted = true;
      this.publish({
        ready: true,
        transfer: undefined,
        manual,
        size: data.size,
        bytes: data.size,
        notes: data.notes,
      });
    } catch {
      const paused = controller.signal.aborted;
      this.retryAt = this.o.now() + (paused ? 0 : 5 * 60_000);
      this.publish({ transfer: paused ? (this.plan() ? 'paused' : undefined) : 'failed' });
    } finally {
      this.transfer = undefined;
    }
  }

  cancel() {
    if (this.state?.queued) this.publish({ queued: false });
  }

  async confirm(version: string) {
    const authorized = this.pending;
    if (this.checking) await this.checking.catch(() => {});
    if (authorized !== this.pending) return;
    const data = this.pending;
    if (!this.state?.ready || !data || version !== data.version || this.state.installing || this.transfer)
      return;
    if (this.active && !this.state.manual) {
      this.publish({ queued: true });
      return;
    }
    this.publish({ installing: true, queued: false, installFailed: false });
    let intact = true;
    try {
      if (!this.trusted) {
        const digest = await publishedDigest(version);
        if (digest !== data.digest) {
          intact = false;
          throw Error('Release checksum changed');
        }
        this.trusted = true;
      }
      intact = false;
      await verifyDownload(data.file, data.digest);
      intact = true;
      const result = this.active && !this.state.manual ? 'waiting' : await this.o.install(data);
      this.publish({ installing: result === 'installing', queued: result === 'waiting' });
    } catch {
      if (!intact) this.pending = undefined;
      this.publish({ installing: false, queued: false, ready: intact, installFailed: true });
    }
  }

  close() {
    this.transfer?.controller.abort();
    this.cancel();
  }
}
