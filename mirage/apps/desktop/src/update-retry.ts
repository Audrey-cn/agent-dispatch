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
