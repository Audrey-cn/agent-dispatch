import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createDockVisibility } from "../../../apps/desktop/src/dock-visibility";

function makeDock() {
  let visible = true;
  const dock = {
    show: vi.fn(async () => { visible = true; }),
    hide: vi.fn(() => { visible = false; }),
    isVisible: () => visible,
  };
  return { dock, control: createDockVisibility(dock) };
}

describe("macOS Dock visibility", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("hides immediately without retrying a successful hide", () => {
    const { dock, control } = makeDock();
    control.hide();
    expect(dock.isVisible()).toBe(false);
    vi.advanceTimersByTime(2200);
    expect(dock.hide).toHaveBeenCalledTimes(1);
    control.show();
    expect(dock.isVisible()).toBe(true);
  });

  it("retries only once after the native cooldown, even after multiple closes", () => {
    const { dock, control } = makeDock();
    dock.hide.mockImplementation(() => {});
    control.hide();
    vi.advanceTimersByTime(700);
    control.hide();
    vi.advanceTimersByTime(1099);
    expect(dock.hide).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    expect(dock.hide).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(5000);
    expect(dock.hide).toHaveBeenCalledTimes(3);
  });

  it("does not hide a reopened deck when a stale retry would fire", () => {
    const { dock, control } = makeDock();
    control.hide();
    control.show();
    vi.advanceTimersByTime(1200);
    expect(dock.isVisible()).toBe(true);
    expect(dock.hide).toHaveBeenCalledTimes(1);
  });

  it("cancels the final check on quit", () => {
    const { dock, control } = makeDock();
    dock.hide.mockImplementation(() => {});
    control.hide();
    control.dispose();
    vi.advanceTimersByTime(1200);
    expect(dock.hide).toHaveBeenCalledTimes(1);
  });
});
