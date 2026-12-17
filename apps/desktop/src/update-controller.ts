import {
  downloadRelease,
  inspectRelease,
  publishedDigest,
  pruneUpdates,
  ReleaseSession,
  restoreUpdate,
  shouldPrefetch,
  UpdateCheckError,
  verifyDownload,
  type CheckTrace,
  type VerifiedDownload,
} from './updates.js';
import type { DesktopPrefs, UpdateState } from './update-types.js';

type UpdatePreferences = Pick<DesktopPrefs, 'autoCheckUpdates' | 'autoDownload'>;

function withdrawnOrInvalid(error: unknown) {
  return error instanceof UpdateCheckError &&
    ['HTTP_404', 'HTTP_410', 'INCOMPLETE_RELEASE', 'INVALID_CHECKSUM'].includes(error.code);
}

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
  onChecked?: () => void;
  session?: ReleaseSession;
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
  private transferFailures = 0;
  private snoozeUntil = 0;
  private consentRevision = 0;
  private closed = false;
  private readonly session: ReleaseSession;
  private checking?: Promise<UpdateState>;
  private transfer?: { controller: AbortController; background: boolean };

  constructor(private readonly o: Options) {
    this.lastWork = o.now();
    this.session = o.session ?? new ReleaseSession();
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
    if (!this.closed) this.o.publish(this.state);
  }

  restore() {
    if (this.state || this.checking || this.closed) return Promise.resolve();
    return (this.restoring ??= this.loadCache().finally(() => {
      this.restoring = undefined;
    }));
  }
  private async loadCache() {
    const cached = await restoreUpdate(this.o.root, this.o.current);
    if (!cached || this.closed) return;
    const manual = !(await this.o.canReplace().catch(() => false));
    this.pending = cached;
    this.state = {
      latest: cached.version,
      available: true,
      ready: true,
      size: cached.size,
      notes: cached.notes,
      manual,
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
    const skipped = this.state && !this.state.skipped && p.skippedUpdateVersion === this.state.latest;
    if (skipped || ((!p.autoDownload || !p.autoCheckUpdates) && this.transfer?.background))
      this.transfer?.controller.abort();
    if (skipped) this.cancel();
    this.publish(!this.state?.ready && !this.transfer && this.state?.transfer !== 'failed'
      ? { transfer: this.plan() } : {});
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
    if (this.closed) throw Error('Updater closed');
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
      this.session,
    ).catch(async (error: unknown) => {
      if (this.pending && withdrawnOrInvalid(error)) {
        await this.discardInstaller();
        this.publish({ queued: false, ready: false, installFailed: true });
      }
      throw error;
    });
    const previous = this.state;
    const retained =
      available &&
      this.pending?.version === latest &&
      (asset?.size === undefined || asset.size === previous?.size) &&
      (!asset?.digest || asset.digest === 'sha256:' + this.pending.digest);
    const invalidated = !retained && this.pending?.version === latest;
    if (!retained) {
      const sameRelease = previous?.latest === latest && !invalidated;
      if (!sameRelease) {
        this.snoozeUntil = 0;
        this.retryAt = 0;
        this.transferFailures = 0;
      }
      this.pending = undefined;
      this.trusted = false;
      this.state = { latest, available, notes, size: asset?.size };
      this.publish({ transfer: sameRelease && previous.transfer === 'failed' ? 'failed' : this.plan() });
    } else {
      if (asset?.digest) this.trusted = true;
      this.publish(notes.zh.length || notes.en.length ? { notes } : {});
    }
    // A replaced asset can retain its version. Do not restore its old bytes on restart.
    await pruneUpdates(root, available && !invalidated ? latest : undefined).catch(() => {});
    if (!this.closed) this.o.onChecked?.();
    return this.state!;
  }

  private async discardInstaller() {
    this.pending = undefined;
    this.trusted = false;
    await pruneUpdates(this.o.root).catch(() => {});
  }

  later(version: string) {
    if (!this.state?.ready || this.state.latest !== version) return;
    this.cancel();
    this.snoozeUntil = this.o.now() + 2 * 60 * 60_000;
    this.publish();
  }

  async tick() {
    if (this.closed) return;
    if (this.transfer?.background && !this.o.online()) this.transfer.controller.abort();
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
    if (s.ready || s.installFailed || this.o.now() < this.retryAt || this.session.remaining('assets')) return;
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
    const revision = this.consentRevision;
    if (this.checking) await this.checking.catch(() => {});
    if (this.closed || revision !== this.consentRevision || this.transfer ||
        !this.state?.available || version !== this.state.latest || this.state.ready) return;
    const controller = new AbortController();
    this.transfer = { controller, background };
    this.publish({ transfer: 'downloading', installFailed: false });
    let last = -Infinity;
    let superseded = false;
    try {
      const data = await downloadRelease(this.o.current, version, this.o.root, this.o.report, {
        cache: true,
        session: this.session,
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
      const manual = !(await this.o.canReplace().catch(() => false));
      this.transferFailures = 0;
      this.retryAt = 0;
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
    } catch (error) {
      const paused = controller.signal.aborted || (background && !this.o.online());
      superseded = !paused && error instanceof UpdateCheckError && error.code === 'UPDATE_SUPERSEDED';
      if (superseded) {
        this.retryAt = Infinity;
      } else if (!paused) {
        // Bound background traffic even if a focus check keeps finding this release.
        const delay = [5 * 60_000, 15 * 60_000][this.transferFailures++] ?? Infinity;
        const serverDelay = error instanceof UpdateCheckError ? error.retryAfterMs ?? 0 : 0;
        this.retryAt = this.o.now() + Math.max(delay, serverDelay);
      }
      if (!superseded) this.publish({ transfer: paused ? (this.plan() ? 'paused' : undefined) : 'failed' });
    } finally {
      this.transfer = undefined;
    }
    // Refresh the candidate without transferring consent to the replacement.
    if (superseded && !this.closed) {
      const refreshed = await this.check().catch(() => undefined);
      if (!refreshed || refreshed.latest === version) this.publish({ transfer: 'failed' });
    }
  }

  cancel() {
    // Revocation also applies to confirmations waiting for discovery or file verification.
    this.consentRevision++;
    if (this.state?.queued) this.publish({ queued: false });
  }

  async confirm(version: string) {
    const revision = this.consentRevision;
    const authorized = this.pending;
    if (this.checking) await this.checking.catch(() => {});
    if (this.closed || revision !== this.consentRevision || authorized !== this.pending) return;
    const data = this.pending;
    if (!this.state?.ready || !data || version !== data.version || this.state.installing || this.transfer)
      return;
    if (this.active && !this.state.manual) {
      this.publish({ queued: true, installFailed: false });
      return;
    }
    this.publish({ installing: true, queued: false, installFailed: false });
    let intact = true;
    try {
      if (!this.trusted) {
        const digest = await publishedDigest(version, this.session, this.o.report);
        if (digest !== data.digest) {
          intact = false;
          throw Error('Release checksum changed');
        }
        this.trusted = true;
      }
      intact = false;
      await verifyDownload(data.file, data.digest);
      intact = true;
      if (revision !== this.consentRevision) {
        this.publish({ installing: false });
        return;
      }
      const result = this.active && !this.state.manual ? 'waiting' : await this.o.install(data);
      this.publish({
        installing: result === 'installing',
        manual: result === 'saved' || this.state.manual,
        queued: result === 'waiting' && revision === this.consentRevision,
      });
    } catch (error) {
      if (!this.trusted && withdrawnOrInvalid(error)) intact = false;
      if (!intact) await this.discardInstaller();
      this.publish({ installing: false, queued: false, ready: intact, installFailed: true });
    }
  }

  close() {
    this.closed = true;
    this.transfer?.controller.abort();
    this.cancel();
  }
}
