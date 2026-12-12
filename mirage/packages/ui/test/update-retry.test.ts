import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { UpdateCheckError } from "../../../apps/desktop/src/updates";
import {
  scheduleUpdateRetry,
  clearUpdateRetry,
} from "../../../apps/desktop/src/update-retry";

describe("update-retry", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clearUpdateRetry();
  });
  afterEach(() => {
    clearUpdateRetry();
    vi.useRealTimers();
  });

  it("schedules one retry after 60s for network error", async () => {
    const run = vi.fn(async () => {});
    scheduleUpdateRetry(new UpdateCheckError("network", "ECONNRESET"), run);

    await vi.advanceTimersByTimeAsync(59_000);
    expect(run).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("schedules one retry for timeout error", async () => {
    const run = vi.fn(async () => {});
    scheduleUpdateRetry(new UpdateCheckError("timeout", "ETIMEDOUT"), run);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("ignores non-transient error kinds", async () => {
    const run = vi.fn(async () => {});
    scheduleUpdateRetry(new UpdateCheckError("http", "500"), run);
    await vi.advanceTimersByTimeAsync(70_000);
    expect(run).not.toHaveBeenCalled();
  });

  it("ignores non-UpdateCheckError errors", async () => {
    const run = vi.fn(async () => {});
    scheduleUpdateRetry(new Error("boom"), run);
    await vi.advanceTimersByTimeAsync(70_000);
    expect(run).not.toHaveBeenCalled();
  });

  it("prevents overlap while a retry is pending", async () => {
    const run = vi.fn(async () => {});
    const err = new UpdateCheckError("network", "ECONNRESET");
    scheduleUpdateRetry(err, run);
    scheduleUpdateRetry(err, run);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("clearUpdateRetry cancels pending retry", async () => {
    const run = vi.fn(async () => {});
    scheduleUpdateRetry(new UpdateCheckError("network", "EPIPE"), run);
    clearUpdateRetry();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(run).not.toHaveBeenCalled();
  });
});
