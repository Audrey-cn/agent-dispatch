import { chmodSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { trustedExecutable } from "../../../apps/desktop/src/dispatch-executable";

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

it.skipIf(process.platform === "win32")("rejects group-writable parents and setuid executables", () => {
  dir = mkdtempSync(join(tmpdir(), "dispatch-executable-"));
  const bin = join(dir, "bin");
  mkdirSync(bin, { mode: 0o700 });
  const exe = join(bin, "tool");
  writeFileSync(exe, "", { mode: 0o755 });
  expect(trustedExecutable(exe)?.file).toBe(realpathSync(exe));

  chmodSync(bin, 0o770);
  expect(trustedExecutable(exe)).toBeUndefined();
  chmodSync(bin, 0o700);
  expect(trustedExecutable(exe)?.file).toBe(realpathSync(exe));

  chmodSync(exe, 0o775);
  expect(trustedExecutable(exe)).toBeUndefined();
  chmodSync(exe, 0o4755);
  expect(trustedExecutable(exe)).toBeUndefined();
  chmodSync(exe, 0o755);
  expect(trustedExecutable(exe)?.file).toBe(realpathSync(exe));
});
