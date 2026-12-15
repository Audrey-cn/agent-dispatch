import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parse, stringify } from 'smol-toml';
import { setupSnippets } from '../../../apps/desktop/src/dispatch-setup';
import { registerDispatch } from '../../../apps/desktop/src/dispatch-registration';

const spawn = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(), spawn,
}));

const hosts = ['claude', 'codex'] as const;
type Host = (typeof hosts)[number];
let dir: string, home: string, cliDir: string;
const name = 'mirage-dispatch';
const exe = (host: Host) => host + (process.platform === 'win32' ? '.exe' : '');
const config = (host: Host) => host === 'claude' ? '.claude.json' : 'config.toml';
const profile = (host: Host) => join(home, host === 'claude' ? '' : '.codex', config(host));
const setup = (project = false) => setupSnippets(process.platform, process.arch, false,
  join(dir, "Test '中文' $(no-shell)", 'mirage-dispatch'), undefined, project ? {
    root: join(dir, "User's Project", '.agent-dispatch'), pin: 'ab'.repeat(32),
    name: 'fixture', capabilities: ['count'], external: [],
  } : undefined);

function put(path: string, data: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data, {mode:0o600});
}

function native(_program: string, argv: string[], options: any, mutate?: (data: any) => void) {
  const [, op, scope] = argv;
  const claude = scope === '-s';
  const [server, , command, ...args] = argv.slice(claude ? 4 : 2);
  const file = join(options.cwd, config(claude ? 'claude' : 'codex'));
  const raw = readFileSync(file, 'utf8');
  const doc: any = claude ? JSON.parse(raw) : parse(raw);
  const servers = doc[claude ? 'mcpServers' : 'mcp_servers'] ??= {};
  if (op === 'add') servers[server!] = claude ? { command, args, type:'stdio', env:{} } : { command, args };
  else delete servers[server!];
  if (claude) doc.machineID = 'not-for-publication';
  mutate?.(doc);
  put(file, claude ? JSON.stringify(doc) : stringify(doc));
  const child = new EventEmitter();
  queueMicrotask(() => child.emit('exit', 0));
  return child;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dispatch-registration-'));
  home = join(dir, 'agent-sandbox');
  cliDir = join(home, '.local/bin');
  mkdirSync(cliDir, {recursive:true});
  for (const host of hosts) writeFileSync(join(cliDir, exe(host)), 'inert test executable', {mode:0o755});
  vi.stubEnv('MIRAGE_SMOKE_DISPATCH_REGISTRATION', '1');
  vi.stubEnv('MIRAGE_DATA_DIR', dir);
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(dir, 'other-claude'));
  vi.stubEnv('CODEX_HOME', join(dir, 'other-codex'));
  vi.stubEnv('MIRAGE_TEST_SECRET', 'not-for-child');
  spawn.mockReset().mockImplementation(native);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, {recursive:true,force:true});
});

it.each(hosts)('registers and revokes %s through isolated native argv, preserving unrelated settings', async host => {
  const input = setup(true);
  const json = JSON.parse(input.mcp!.json);
  const server = Object.keys(json.mcpServers)[0]!;
  const { command, args } = json.mcpServers[server];
  input.mcp![host] = 'a display string must never run';
  const original = host === 'claude' ? { keep:true, mcpServers:{other:{command:'leave-alone'}} }
    : { keep:true, mcp_servers:{other:{command:'leave-alone'}} };
  put(profile(host), host === 'claude' ? JSON.stringify(original) : stringify(original as any));
  const perform = (op: 'status'|'add'|'remove') => registerDispatch(host, input, op);
  expect(await perform('status')).toBe('absent');
  expect(await perform('add')).toBe('connected');
  expect(await perform('add')).toBe('connected');
  expect(await perform('status')).toBe('connected');
  expect(spawn).toHaveBeenCalledTimes(1);
  const [, argv, options] = spawn.mock.calls[0]!;
  const scope = host === 'claude' ? ['-s','user'] : [];
  expect(argv).toEqual(['mcp','add',...scope,server,'--',command,...args]);
  expect(options).toMatchObject({shell:false, stdio:'ignore', timeout:10000});
  expect(options.env.HOME).toBe(options.cwd);
  expect(options.env.CLAUDE_CONFIG_DIR).toBe(options.cwd);
  expect(options.env.CODEX_HOME).toBe(options.cwd);
  expect(options.env.MIRAGE_TEST_SECRET).toBeUndefined();
  expect(existsSync(options.cwd)).toBe(false);
  expect(await perform('remove')).toBe('absent');
  expect(await perform('remove')).toBe('absent');
  expect(spawn).toHaveBeenCalledTimes(2);
  expect(spawn.mock.calls[1]![1]).toEqual(['mcp','remove',...scope,server]);
  const persisted = readFileSync(profile(host),'utf8');
  expect(host === 'claude' ? JSON.parse(persisted) : parse(persisted)).toEqual(original);
  expect(existsSync(process.env.CLAUDE_CONFIG_DIR!)).toBe(false);
  expect(existsSync(process.env.CODEX_HOME!)).toBe(false);
});

it.each(hosts)('never overwrites or removes mismatched %s entries', async host => {
  const input = setup();
  const { command, args } = JSON.parse(input.mcp!.json).mcpServers[name];
  for (const entry of [{command:'different',args}, {command,args:[...args,'extra']},
    {command,args,env:{key:'private'}}, {command,args,enabled:false}]) {
    const text = host === 'claude' ? JSON.stringify({mcpServers:{[name]:entry}})
      : stringify({mcp_servers:{[name]:entry}});
    put(profile(host), text);
    for (const action of ['status','add','remove'] as const) {
      expect(await registerDispatch(host,input,action)).toBe('conflict');
    }
    expect(readFileSync(profile(host),'utf8')).toBe(text);
  }
  expect(spawn).not.toHaveBeenCalled();
});

it.each(hosts)('rejects forged %s success and protects a concurrent edit', async host => {
  const path = profile(host);
  spawn.mockImplementationOnce((program,args,opts) => native(program,args,opts,doc => {
    (doc.mcpServers ?? doc.mcp_servers)[name].args.push('extra');
  }));
  expect(await registerDispatch(host,setup(),'add')).toBe('failed');
  expect(existsSync(path)).toBe(false);
  const changed = host === 'claude' ? '{"changed":true}' : 'changed=true';
  spawn.mockImplementationOnce((program,args,opts) => native(program,args,opts,() => put(path,changed)));
  expect(await registerDispatch(host,setup(),'add')).toBe('failed');
  expect(readFileSync(path,'utf8')).toBe(changed);
});

it('rejects non-Mirage argument shapes, malformed profiles and duplicate JSON keys', async () => {
  const forged = setup();
  forged.mcp!.json = forged.mcp!.json.replace('--mcp','--unknown');
  expect(await registerDispatch('claude',forged,'add')).toBe('failed');
  for (const data of ['broken', '{"mcpServers":{"mirage-dispatch":{}},"mcpServers":{}}']) {
    put(profile('claude'),data);
    expect(await registerDispatch('claude',setup(),'add')).toBe('failed');
    expect(readFileSync(profile('claude'),'utf8')).toBe(data);
  }
  expect(spawn).not.toHaveBeenCalled();
});

it('never falls through to real client locations during smoke or sandbox runs', async () => {
  rmSync(join(cliDir,exe('codex')));
  expect(await registerDispatch('codex',setup(),'add')).toBe('missing');
  vi.stubEnv('MIRAGE_SMOKE_DISPATCH_REGISTRATION',undefined);
  vi.stubEnv('MIRAGE_SMOKE_CAPTURE','1');
  expect(await registerDispatch('claude',setup(),'add')).toBe('failed');
  vi.stubEnv('MIRAGE_DATA_DIR',undefined);
  expect(await registerDispatch('claude',setup(),'add')).toBe('failed');
  expect(spawn).not.toHaveBeenCalled();
});

it('does not treat a custom data directory as smoke isolation', async () => {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('MIRAGE_SMOKE_')) vi.stubEnv(key, undefined);
  }
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('MIRAGE_DATA_DIR', dir);
  expect(await registerDispatch('claude',setup(),'add')).toBe('connected');
  expect(existsSync(join(dir, 'other-claude', '.claude.json'))).toBe(true);
  expect(existsSync(join(dir, 'agent-sandbox', '.claude.json'))).toBe(false);
  expect(await registerDispatch('claude',setup(),'remove')).toBe('absent');
});

it.skipIf(process.platform === 'win32')('rejects an executable in a group-writable directory', async () => {
  const { chmodSync } = await import('node:fs');
  chmodSync(cliDir, 0o775);
  try {
    expect(await registerDispatch('claude',setup(),'add')).toBe('missing');
    expect(spawn).not.toHaveBeenCalled();
  } finally {
    chmodSync(cliDir, 0o755);
  }
});

it.skipIf(process.platform === 'win32')('refuses a symlinked client configuration', async () => {
  const elsewhere = join(dir,'other');
  put(elsewhere,'{}');
  symlinkSync(elsewhere,profile('claude'));
  expect(await registerDispatch('claude',setup(),'add')).toBe('failed');
  expect(readFileSync(elsewhere,'utf8')).toBe('{}');
  expect(spawn).not.toHaveBeenCalled();
});

it('rejects a native Codex edit to unrelated settings even after a successful exit', async () => {
  const original = '# preserve comments\nkeep = "unchanged"\n';
  put(profile('codex'),original);
  spawn.mockImplementationOnce((program,args,opts) => native(program,args,opts,doc => { doc.keep = 'modified'; }));
  expect(await registerDispatch('codex',setup(),'add')).toBe('failed');
  expect(readFileSync(profile('codex'),'utf8')).toBe(original);
});

it('does not leak CLI errors or leave staging data behind', async () => {
  spawn.mockImplementationOnce(() => {
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('error', new Error('private config details')));
    return child;
  });
  expect(await registerDispatch('claude',setup(),'add')).toBe('failed');
  expect(existsSync(spawn.mock.calls[0]![2].cwd)).toBe(false);
  expect(existsSync(profile('claude'))).toBe(false);
});

it.each(hosts)('respects explicit %s account directories outside smoke mode', async host => {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('MIRAGE_SMOKE_') || ['MIRAGE_DATA_DIR', 'MIRAGE_CONFIG_PATH', 'MIRAGE_UI_DEV_URL', 'MIRAGE_PORT'].includes(key)) {
      vi.stubEnv(key,undefined);
    }
  }
  vi.stubEnv('HOME',home);
  vi.stubEnv('USERPROFILE',home);
  const custom = host === 'claude' ? process.env.CLAUDE_CONFIG_DIR! : process.env.CODEX_HOME!;
  expect(await registerDispatch(host,setup(),'add')).toBe('connected');
  expect(existsSync(join(custom,config(host)))).toBe(true);
  expect(existsSync(profile(host))).toBe(false);
  expect(await registerDispatch(host,setup(),'remove')).toBe('absent');
});

it.each(['{"theme":"dark"}','{"theme":"dark","mcpServers":{}}'])('restores the original Claude container in %s',async text => {
  put(profile('claude'), text);
  expect(await registerDispatch('claude',setup(),'add',dir)).toBe('connected');
  expect(await registerDispatch('claude',setup(),'remove',dir)).toBe('absent');
  expect(readFileSync(profile('claude'),'utf8')).toBe(text);
});

it.each(hosts)('removes a new, otherwise empty %s profile only if its bytes are unchanged',async host => {
  expect(await registerDispatch(host,setup(),'add',dir)).toBe('connected');
  expect(await registerDispatch(host,setup(),'remove',dir)).toBe('absent');
  expect(existsSync(profile(host))).toBe(false);
});
