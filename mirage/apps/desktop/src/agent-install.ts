import { statSync, type Stats } from "node:fs";
import { posix, win32 } from "node:path";
import type { AgentId } from "@agy-mirage/core";

type Candidate = { id: AgentId; command?: string };
type Inspect = (path: string) => Pick<Stats, "isDirectory" | "isFile" | "mode"> | undefined;

const macApps: Partial<Record<AgentId, string>> = {
  codex: "Codex", "claude-desktop": "Claude", hermes: "Hermes", dsh: "DeepSeek Harness", zcode: "ZCode",
  "qoder-desktop": "Qoder", "qoder-desktop-cn": "Qoder CN",
};

// Omit the home directory in sandbox mode. Never consult PATH, enumerate directories or run a client.
export function createAgentInstallProbe(
  home: string | undefined,
  platform: NodeJS.Platform = process.platform,
  inspect: Inspect = file => statSync(file, { throwIfNoEntry: false }),
): (candidate: Candidate) => boolean {
  const windows = platform === "win32";
  const { isAbsolute, join } = windows ? win32 : posix;
  if (!home || !isAbsolute(home)) return () => false;

  const applications = platform === "darwin" ? ["/Applications", join(home, "Applications")] : [];
  // pnpm changed its global binary directory from PNPM_HOME to PNPM_HOME/bin.
  const pnpm = join(home, windows ? "AppData/Local/pnpm" : platform === "darwin" ? "Library/pnpm" : ".local/share/pnpm");
  const bins = [
    join(home, ".local/bin"),
    ...(windows ? [
      join(home, "AppData/Roaming/npm"), join(home, "AppData/Local/Microsoft/WinGet/Links"),
      join(home, "AppData/Local/Volta/bin"), join(home, "scoop/shims"),
    ] : [
      "/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", join(home, "bin"),
      join(home, ".npm-global/bin"), join(home, ".volta/bin"), join(home, ".cargo/bin"), join(home, ".yarn/bin"),
    ]),
    join(home, ".bun/bin"), pnpm, join(pnpm, "bin"),
  ];
  const extensions = windows ? [".exe", ".cmd"] : [""];
  function matches(file: string, bundle = false) {
    try {
      const entry = inspect(file);
      return bundle ? !!entry?.isDirectory() : !!entry?.isFile() && (windows || (entry.mode & 0o111) !== 0);
    } catch {
      // One inaccessible location should not mark the client's configuration as conflicted.
      return false;
    }
  }
  return ({ id, command }) => {
    const app = macApps[id];
    if (app && applications.some(dir => matches(join(dir, app + ".app"), true))) return true;
    if (!command || !/^[a-z0-9][a-z0-9_-]*$/i.test(command)) return false;
    if (!windows && id === "opencode" && matches(join(home, ".opencode/bin", command))) return true;
    return bins.some(dir => extensions.some(ext => matches(join(dir, command + ext))));
  };
}
