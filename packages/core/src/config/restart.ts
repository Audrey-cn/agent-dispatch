import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const mac = {
  async running() {
    try {
      await run('/usr/bin/pgrep', ['-x', '-u', String(process.getuid!()), 'Antigravity'], { timeout: 2000 });
      return true;
    } catch (error) {
      if ((error as { code?: number }).code === 1) return false;
      throw error;
    }
  },
  quit: () => run('/usr/bin/osascript', ['-e', 'tell application "Antigravity" to quit'], { timeout: 8000 }),
  launch: () => run('/usr/bin/open', ['-a', 'Antigravity'], { timeout: 8000 }),
  wait: () => new Promise<void>((resolve) => setTimeout(resolve, 250)),
};

export const desktopRunning = mac.running;

export async function restartDesktop(
  system: {
    running: () => Promise<boolean>;
    quit: () => Promise<unknown>;
    launch: () => Promise<unknown>;
    wait: () => Promise<void>;
  } = mac,
  launchOnly = false,
) {
  async function waitFor(running: boolean) {
    let consecutive = 0;
    for (let i = 0; i < 24; i++) {
      await system.wait();
      consecutive = (await system.running()) === running ? consecutive + 1 : 0;
      if (consecutive >= (running ? 3 : 1)) return true;
    }
    return false;
  }
  if (await system.running()) {
    // An “Open” click must never quit an app started after the prompt appeared.
    if (launchOnly) return;
    // An Apple event can lose its reply when the receiver exits.
    try {
      await system.quit();
    } catch {
      // Process state below is authoritative even if the command failed.
    }
    if (!(await waitFor(false))) throw new Error('Quit not confirmed');
  }
  // Launch Services can accept an open while the old instance is still
  // deregistering. Retry once only if no process is present.
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt === 0 || !(await system.running())) {
      try {
        await system.launch();
      } catch {
        // An open timeout does not establish that the client failed to start.
      }
    }
    if (await waitFor(true)) return;
  }
  throw new Error('Launch not confirmed');
}
