import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { pullPeer } from "../../../apps/desktop/src/research-channel";
import { readPair, ResearchLink } from "../../../apps/desktop/src/research-link";
import { ResearchStore } from "../../../apps/desktop/src/research";

// Keep the real consent store and scheduler. No SSH or Python installation needed.
vi.mock("../../../apps/desktop/src/research-channel", () => ({ pullPeer: vi.fn() }));
vi.mock("node:child_process", () => ({
  execFile(_path: string, args: string[], _options: unknown, done: (err: null, out: string) => void) {
    expect(args.at(-1)).toBe("status");
    done(null, JSON.stringify({ ok: true, hasReports: false, decision: "empty", period: null, shareByBand: {} }));
    return {};
  },
}));

it.skipIf(process.platform === "win32")("polls on startup, retries after 15 minutes, and stops after withdrawal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mirage-poll-"));
  const receiver = join(dir, "receiver");
  mkdirSync(receiver, { mode: 0o700 });
  writeFileSync(join(receiver, "ingest.py"), "", { mode: 0o600 });
  writeFileSync(join(dir, "pair.json"), JSON.stringify({
    role: "receiver", receiver: "Test", peer: "test", key: "ab".repeat(32),
  }), { mode: 0o600 });
  const pair = readPair(dir)!;
  const store = new ResearchStore(join(dir, "study.sqlite3"), Date.now, pair.binding);
  const link = new ResearchLink(dir, store, pair);
  const interval = 15 * 60_000;
  const pull = vi.mocked(pullPeer).mockRejectedValueOnce(Error("Offline")).mockResolvedValue(undefined);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    store.choose(true);
    store.chooseDelivery(true);
    link.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(pull).toHaveBeenCalledTimes(1);
    expect(link.status().delivery?.state).toBe("retry");
    await vi.advanceTimersByTimeAsync(interval - 1);
    expect(pull).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(pull).toHaveBeenCalledTimes(2);
    expect(link.status().delivery?.state).toBe("connected");
    await link.change("disable");
    await vi.advanceTimersByTimeAsync(interval * 2);
    expect(pull).toHaveBeenCalledTimes(2);
    expect(link.status().delivery?.state).toBe("off");
    expect(link.status().enabled).toBe(true);
  } finally {
    link.close();
    vi.useRealTimers();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
