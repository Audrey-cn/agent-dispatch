import { win32 } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createAgentInstallProbe } from '../../../apps/desktop/src/agent-install';

const home = '/fixture/home';
const windowsHome = 'C:\\Users\\Fixture';
const bundle = { isDirectory: () => true, isFile: () => false, mode: 0o755 };
const executable = { isDirectory: () => false, isFile: () => true, mode: 0o755 };
const file = { ...executable, mode: 0o644 };
const codex = { id: 'codex', command: 'codex' } as const;

it.each(['darwin', 'linux', 'win32'] as const)('does not probe any real or relative paths in the sandbox (%s)', platform => {
  const inspect = vi.fn(() => bundle);
  for (const root of [undefined, '', 'project']) {
    const installed = createAgentInstallProbe(root, platform, inspect);
    expect(installed(codex)).toBe(false);
    expect(installed({ id: 'claude-desktop' })).toBe(false);
  }
  expect(inspect).not.toHaveBeenCalled();
});

it('detects only known desktop bundle names under system and user Applications on macOS', () => {
  const inspect = vi.fn((path: string) => ['/Applications/Codex.app', home + '/Applications/Claude.app'].includes(path) ? bundle : undefined);
  const installed = createAgentInstallProbe(home, 'darwin', inspect);
  expect(installed(codex)).toBe(true);
  expect(installed({ id: 'claude-desktop' })).toBe(true);
  expect(installed({ id: 'claude' })).toBe(false);
  expect(installed({ id: 'pi' })).toBe(false);
  expect(inspect.mock.calls.flat()).toEqual(['/Applications/Codex.app', '/Applications/Claude.app', home + '/Applications/Claude.app']);
  expect(createAgentInstallProbe(home, 'linux', () => bundle)({ id: 'claude-desktop' })).toBe(false);
  expect(createAgentInstallProbe(home, 'darwin', () => file)({ id: 'claude-desktop' })).toBe(false);
});

it.each(['Qoder', 'Qoder CN'])('detects the %s macOS bundle independently of the other edition and CLI', name => {
  const installed = createAgentInstallProbe(home, 'darwin', file => file === '/Applications/' + name + '.app' ? bundle : undefined);
  expect(installed({ id: 'qoder-desktop' })).toBe(name === 'Qoder');
  expect(installed({ id: 'qoder-desktop-cn' })).toBe(name === 'Qoder CN');
  expect(installed({ id: 'qoder', command: 'qodercli' })).toBe(false);
  expect(installed({ id: 'qoder-cn', command: 'qoderclicn' })).toBe(false);
});

it.each([
  ['darwin', '/opt/homebrew/bin'], ['darwin', home + '/Library/pnpm'], ['darwin', home + '/Library/pnpm/bin'],
  ['linux', home + '/.local/share/pnpm/bin'], ['linux', home + '/.local/bin'], ['linux', home + '/.npm-global/bin'],
  ['linux', home + '/.volta/bin'], ['linux', home + '/.bun/bin'], ['linux', home + '/.cargo/bin'],
] as const)('finds executable shims in fixed %s directories including %s', (platform, dir) => {
  const installed = createAgentInstallProbe(home, platform, path => path === dir + '/codex' ? executable : undefined);
  expect(installed(codex)).toBe(true);
});

it.each(['AppData/Roaming/npm', '.local/bin', 'AppData/Local/pnpm', 'AppData/Local/pnpm/bin',
  'AppData/Local/Microsoft/WinGet/Links', 'AppData/Local/Volta/bin', 'scoop/shims', '.bun/bin'])(
  'accepts Windows launchers in %s without running them', dir => {
    for (const name of ['codex.exe', 'codex.cmd']) {
      const target = win32.join(windowsHome, dir, name);
      expect(createAgentInstallProbe(windowsHome, 'win32', path => path === target ? file : undefined)(codex)).toBe(true);
    }
  });

it('checks only OpenCode in its private installation directory and rechecks after a new install', () => {
  const inspect = vi.fn((_path: string): typeof executable | undefined => undefined);
  const installed = createAgentInstallProbe(home, 'linux', inspect);
  const opencode = { id: 'opencode', command: 'opencode' } as const;
  expect(installed(opencode)).toBe(false);
  inspect.mockImplementation(path => path.startsWith(home + '/.opencode/bin/') ? executable : undefined);
  expect(installed(opencode)).toBe(true);
  expect(installed(codex)).toBe(false);
});

it('ignores invalid commands, unreadable locations, directories and non-executable POSIX files', () => {
  const inspect = vi.fn((path: string) => {
    if (path.startsWith('/usr/')) throw new Error('access denied');
    return path.startsWith(home) ? file : bundle;
  });
  const installed = createAgentInstallProbe(home, 'linux', inspect);
  for (const command of ['../other', 'a/b', 'a\\b', '/tmp/cli', 'cli --flag', 'cli.exe']) {
    expect(installed({ id: 'claude', command })).toBe(false);
  }
  expect(inspect).not.toHaveBeenCalled();
  expect(installed(codex)).toBe(false);
  expect(inspect.mock.calls.every(([path]) => path.endsWith('/codex') && !path.includes('node_modules'))).toBe(true);
  expect(createAgentInstallProbe(windowsHome, 'win32', () => bundle)(codex)).toBe(false);
});
