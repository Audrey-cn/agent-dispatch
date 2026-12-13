import { spawnSync } from "node:child_process";
import { join } from "node:path";
import type { AgentId, AgentManager, BridgeStore } from "@agy-mirage/core";

// These adapters require the application to be closed. Only probe fixed
// executable names, never command lines, client sessions or sign-in state.
const quitFirst: Partial<Record<AgentId, string[]>> = {
  "claude-desktop": ["Claude"],
  "workbuddy": ["WorkBuddy"],
  "workbuddy-global": ["WorkBuddy", "WorkBuddy AI"],
  zcode: ["ZCode"],
  mcode: ["mcode", "MiniMax Code"],
  dsh: ["dsh", "DeepSeek Harness"],
};

export function syncBlocked(id: AgentId): boolean {
  const names = quitFirst[id];
  if (!names) return false;
  const options = { timeout: 1000, windowsHide: true, maxBuffer: 64 * 1024 };
  if (process.platform === "win32") {
    const executable = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tasklist.exe");
    return names.some(name => {
      const probe = spawnSync(executable, ["/FI", "IMAGENAME eq " + name + ".exe", "/FO", "CSV", "/NH"], options);
      // A match is a CSV row. No matches produces a localized informational line.
      return probe.status !== 0 || !probe.stdout?.length || /^"/m.test(probe.stdout.toString().trim());
    });
  }
  if (!process.getuid) return true;
  // Linux truncates the kernel process name to 15 bytes.
  const matches = names.map(name => process.platform === "linux" ? name.slice(0, 15) : name);
  const probe = spawnSync("/usr/bin/pgrep", ["-i", "-x", "-u", String(process.getuid()), matches.join("|")], options);
  return probe.status !== 1; // Unknown or timed out is not evidence the app exited.
}

export function watchAgentCatalogs(
  store: Pick<BridgeStore, "onRoutesChanged">,
  agents: Pick<AgentManager, "syncCatalogs">,
  paused: () => boolean,
  refresh: () => void,
) {
  let timer: NodeJS.Timeout | undefined;
  let deferred = false;
  function schedule(publish: boolean, retry = 0) {
    clearTimeout(timer);
    deferred = false;
    if (!publish) return;
    timer = setTimeout(() => {
      const results = paused() ? undefined : agents.syncCatalogs();
      if (results?.some(item => item.ok || item.issue === "interrupted")) refresh();
      if (!results || results.some(item => item.issue === "busy")) {
        // A desktop client may run for hours. Slow down after the initial
        // retries, but do not require the user to return to the Mirage window.
        schedule(true, Math.min(retry + 1, 4));
        deferred = retry >= 3;
      }
    }, retry === 4 ? 30_000 : retry ? 5000 * retry : 450);
    timer.unref();
  }
  const unsubscribe = store.onRoutesChanged(schedule);
  schedule(true); // Catch up after offline route edits or a previously busy client.
  return {
    focus() { if (deferred) schedule(true); },
    close() { unsubscribe(); clearTimeout(timer); deferred = false; },
  };
}
