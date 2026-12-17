import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { agentCommandCandidates } from "../../../apps/desktop/src/agent-install";
import { canLaunchAgent, createAgentLauncher, resolveLaunchExecutable, windowsShimArgs } from "../../../apps/desktop/src/agent-launch";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fakeChild() {
  const child = new EventEmitter() as EventEmitter & { unref: () => void };
  child.unref = () => {};
  return child;
}

it('lists only fixed trusted search locations for launch candidates', () => {
  const posix = agentCommandCandidates('/home/fixture', { id: 'claude', command: 'claude' }, 'darwin');
  expect(posix).toContain('/home/fixture/.local/bin/claude');
  expect(posix).toContain('/usr/local/bin/claude');
  const windows = agentCommandCandidates('C:\\Users\\fixture', { id: 'claude', command: 'claude' }, 'win32');
  expect(windows).toContain('C:\\Users\\fixture\\.local\\bin\\claude.exe');
  expect(windows).toContain('C:\\Users\\fixture\\.local\\bin\\claude.cmd');
  expect(windows).toContain('C:\\Users\\fixture\\AppData\\Roaming\\npm\\claude.cmd');
  expect(agentCommandCandidates('/home/fixture', { command: '../claude' }, 'linux')).toEqual([]);
  expect(agentCommandCandidates(undefined, { command: 'claude' }, 'linux')).toEqual([]);
});

it('resolves only a trusted executable candidate', () => {
  const seen: string[] = [];
  const resolved = resolveLaunchExecutable('/home/fixture', 'claude', 'linux', (candidate, platform) => {
    seen.push(candidate + ':' + platform);
    return candidate.endsWith('/.local/bin/claude') ? candidate : undefined;
  });
  expect(resolved).toBe('/home/fixture/.local/bin/claude');
  expect(seen[0]).toBe('/home/fixture/.local/bin/claude:linux');
  expect(resolveLaunchExecutable('/home/fixture', 'claude', 'linux', () => undefined)).toBeUndefined();
  expect(resolveLaunchExecutable('/home/fixture', '../claude', 'linux', () => { throw Error('should not run'); })).toBeUndefined();
});

it.runIf(process.platform !== 'win32')('rejects missing, non-executable and untrusted executables', () => {
  const root = mkdtempSync(join(tmpdir(), 'dispatch-launch-test-'));
  roots.push(root);
  expect(resolveLaunchExecutable(root, 'claude', 'darwin')).toBeUndefined();
  mkdirSync(join(root, '.local/bin'), { recursive: true });
  const executable = join(root, '.local/bin/claude');
  writeFileSync(executable, '#!/bin/sh\n', { mode: 0o644 });
  expect(resolveLaunchExecutable(root, 'claude', 'darwin')).toBeUndefined();
  chmodSync(executable, 0o700);
  expect(resolveLaunchExecutable(root, 'claude', 'darwin')).toBe(realpathSync(executable));
  expect(canLaunchAgent(root, 'claude', 'darwin')).toBe(true);
  expect(canLaunchAgent(root, 'gemini', 'darwin')).toBe(false);
});

it('quotes Windows cmd shims as a verbatim /s command and rejects cmd metacharacters', () => {
  expect(windowsShimArgs('C:\\Program Files\\npm\\claude.cmd', ['--model', 'my model'])).toEqual([
    '/d', '/s', '/c', '""C:\\Program Files\\npm\\claude.cmd" --model "my model""',
  ]);
  expect(windowsShimArgs('C:\\npm\\gemini.cmd', [])).toEqual(['/d', '/s', '/c', '""C:\\npm\\gemini.cmd""']);
  expect(() => windowsShimArgs('C:\\npm\\claude.cmd', ['a&b'])).toThrow('unsafe');
  expect(() => windowsShimArgs('C:\\npm\\%PATH%\\claude.cmd', [])).toThrow('unsafe');
});

it('launches a Windows .cmd shim verbatim in a detached visible console without putting the key in argv', () => {
  const secret = 'mrg_' + 'a'.repeat(24) + '_' + 'b'.repeat(43);
  const child = fakeChild();
  const spawnProcess = vi.fn(() => child) as unknown as Parameters<typeof createAgentLauncher>[2];
  const executable = 'C:\\Users\\fixture\\AppData\\Roaming\\npm\\claude.cmd';
  const launcher = createAgentLauncher('C:\\Users\\fixture', 'win32', spawnProcess, () => executable);
  launcher({ command: 'claude', args: ['--model', 'fixture'], env: { ANTHROPIC_AUTH_TOKEN: secret } });
  const call = vi.mocked(spawnProcess).mock.calls[0]!;
  expect(call[0]).toBe(process.env.ComSpec || 'cmd.exe');
  expect(call[1]).toEqual(['/d', '/s', '/c', `""${executable}" --model fixture"`]);
  expect(call[1]!.join(' ')).not.toContain(secret);
  expect(call[2]).toMatchObject({ detached: true, windowsHide: false, shell: false, windowsVerbatimArguments: true });
  expect(call[2]!.env!.ANTHROPIC_AUTH_TOKEN).toBe(secret);
  child.emit('exit', 0);
});

it.runIf(process.platform === 'darwin')('launches through Terminal with inherited environment and no secret in the script or argv', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dispatch-launch-test-'));
  roots.push(root);
  mkdirSync(join(root, '.local/bin'), { recursive: true });
  const executable = join(root, '.local/bin/claude');
  writeFileSync(executable, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const child = fakeChild();
  const spawnProcess = vi.fn(() => child) as unknown as Parameters<typeof createAgentLauncher>[2];
  const launcher = createAgentLauncher(root, 'darwin', spawnProcess);
  const secret = 'mrg_' + 'a'.repeat(24) + '_' + 'b'.repeat(43);
  const previous = process.env.ELECTRON_RUN_AS_NODE;
  process.env.ELECTRON_RUN_AS_NODE = '1';
  try {
    const handle = launcher({ command: 'claude', args: ['--model', 'fixture'], env: { ANTHROPIC_AUTH_TOKEN: secret } });
    const call = vi.mocked(spawnProcess).mock.calls[0]!;
    expect(call[0]).toBe('/usr/bin/open');
    const argv = call[1] as string[];
    expect(argv.slice(0, 4)).toEqual(['-n', '-a', 'Terminal', expect.any(String)]);
    expect(argv.join(' ')).not.toContain(secret);
    const env = call[2]!.env!;
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe(secret);
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    const script = argv[3]!;
    const text = readFileSync(script, 'utf8');
    expect(text).not.toContain(secret);
    expect(text).toContain('--model');
    expect(text).toContain(realpathSync(executable));
    expect(text).toContain('trap finish 0 HUP INT TERM');
    writeFileSync(join(dirname(script), 'done'), '0');
    await handle.exited;
    expect(existsSync(script)).toBe(false);
  } finally {
    if (previous === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
    else process.env.ELECTRON_RUN_AS_NODE = previous;
  }
});
