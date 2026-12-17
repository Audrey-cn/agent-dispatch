export interface CircuitBreakerOptions {
  /** Consecutive retryable failures before opening the circuit. Default: 3 */
  failureThreshold?: number;
  /** Cooldown duration in ms while circuit stays open. Default: 30_000 */
  cooldownMs?: number;
  /** Clock function for deterministic testing. Default: Date.now */
  now?: () => number;
}

export interface CircuitSnapshot {
  upstreamId: string;
  state: "open" | "half-open";
  remainingCooldownMs: number;
  consecutiveFailures: number;
}

interface Entry {
  consecutiveFailures: number;
  openUntil: number;
}

export class UpstreamCircuitBreaker {
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, Entry>();

  constructor(options: CircuitBreakerOptions = {}) {
    this.failureThreshold = Math.max(1, options.failureThreshold ?? 3);
    this.cooldownMs = Math.max(100, options.cooldownMs ?? 30_000);
    this.now = options.now ?? Date.now;
  }

  canTry(upstreamId: string): boolean {
    const entry = this.entries.get(upstreamId);
    if (!entry || entry.openUntil === 0) return true;
    return this.now() >= entry.openUntil;
  }

  remainingCooldownMs(upstreamId: string): number {
    const entry = this.entries.get(upstreamId);
    if (!entry || entry.openUntil === 0) return 0;
    return Math.max(0, entry.openUntil - this.now());
  }

  recordSuccess(upstreamId: string): void {
    this.entries.delete(upstreamId);
  }

  reset(upstreamId?: string): void {
    if (upstreamId) this.entries.delete(upstreamId);
    else this.entries.clear();
  }

  /** Records a retryable failure. Returns true when the circuit opens (or re-opens). */
  recordFailure(upstreamId: string): boolean {
    const now = this.now();
    const prev = this.entries.get(upstreamId);
    const wasHalfOpen = prev !== undefined && prev.openUntil > 0 && now >= prev.openUntil;
    const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1;
    const tripped = wasHalfOpen || consecutiveFailures >= this.failureThreshold;
    this.entries.set(upstreamId, {
      consecutiveFailures,
      openUntil: tripped ? now + this.cooldownMs : 0,
    });
    return tripped;
  }

  snapshot(): CircuitSnapshot[] {
    const now = this.now();
    const list: CircuitSnapshot[] = [];
    for (const [upstreamId, entry] of this.entries) {
      if (entry.openUntil === 0) continue;
      const remaining = Math.max(0, entry.openUntil - now);
      list.push({
        upstreamId,
        state: remaining > 0 ? "open" : "half-open",
        remainingCooldownMs: remaining,
        consecutiveFailures: entry.consecutiveFailures,
      });
    }
    return list;
  }
}
