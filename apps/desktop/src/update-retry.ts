import { UpdateCheckError } from "./updates.js";

let retryTimer: ReturnType<typeof setTimeout> | null = null;

export function clearUpdateRetry(): void {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
}

export function scheduleUpdateRetry(
  error: unknown,
  runCheck: () => Promise<void>,
): void {
  if (!(error instanceof UpdateCheckError)) return;
  if (error.kind !== "network" && error.kind !== "timeout") return;
  if (retryTimer) return;

  retryTimer = setTimeout(() => {
    retryTimer = null;
    void runCheck();
  }, 60_000);
  retryTimer.unref?.();
}

// Window focus, the startup timer and the periodic timer share the same gate.
// Explicit checks bypass the interval, but still count as a fresh result.
export class CheckSchedule {
  private last = -Infinity;
  constructor(private readonly now: () => number = Date.now) {}
  checked() {
    this.last = this.now();
    clearUpdateRetry();
  }
  begin(retry = false) {
    const elapsed = this.now() - this.last;
    if (!retry && elapsed >= 0 && elapsed < 30 * 60_000) return false;
    this.checked();
    return true;
  }
}

export function updateErrorKind(error: unknown) {
  if (!(error instanceof UpdateCheckError)) return 'check';
  if (error.code === 'COOLDOWN') return 'cooldown';
  if (error.kind === 'http' && error.code === 'HTTP_403') return 'forbidden';
  return error.kind;
}

export function isUpdateLaunch(args: string[]) {
  return args.some(arg => arg === '--updated' || arg === '--dispatch-install-failed' ||
    arg === '--dispatch-rollback' || /^--dispatch-update=\.dispatch-update-[a-zA-Z0-9]{6}$/.test(arg));
}
