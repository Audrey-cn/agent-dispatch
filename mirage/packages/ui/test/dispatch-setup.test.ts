import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { dispatchSetup, setupSnippets } from '../../../apps/desktop/src/dispatch-setup';
import { DispatchConnect } from '../src/components/DispatchConnect';
import { verificationPrompt } from '../src/components/DispatchPanel';
import { I18nContext } from '../src/i18n';

const wheel = 'agent_dispatch-0.10.0rc3-py3-none-any.whl';
const binary = "/Applications/Jack's Mirage ($HOME) 中文.app/Contents/Resources/dispatch/mirage-dispatch";
const setup = setupSnippets('darwin', 'arm64', false, binary, '/Applications/Mirage Test/' + wheel);

it('copies only the bundled service, with neither a checkout nor an implicit project', () => {
  const cfg = JSON.parse(setup.mcp!.json);
  expect(cfg).toEqual({mcpServers:{'mirage-dispatch':{command:binary,args:['--mcp']}}});
  expect(setup.cli).toContain("agent-dispatch[mcp] @ file:///Applications/Mirage%20Test/" + wheel);
  expect(setup.cli).not.toMatch(/--force|\.\[mcp\]|https?:/);
  expect(setupSnippets('darwin', 'x64', false, binary, '/' + wheel).cli).toContain('cryptography==48.0.1');
});

it.skipIf(process.platform === 'win32')('preserves terminal arguments with spaces, shell punctuation and unicode', () => {
  for (const name of ['claude','codex'] as const) {
    const output=execFileSync('/bin/sh',['-c', name+'() { printf "%s\\n" "$@"; }; '+setup.mcp![name]],{encoding:'utf8'});
    expect(output.trim().split('\n')).toEqual([
      'mcp','add',...(name==='claude' ? ['-s','user'] : []),'mirage-dispatch','--',binary,'--mcp',
    ]);
  }
});

it('quotes PowerShell paths separately from JSON, and suppresses unstable MCP locations', () => {
  const exe="C:\\Program Files\\A 'B'\\mirage-dispatch.exe";
  const windows=setupSnippets('win32','x64',false,exe,'C:\\A B\\'+wheel);
  expect(windows.terminal).toBe('powershell');
  expect(windows.mcp!.codex).toContain("-- 'C:\\Program Files\\A ''B''\\mirage-dispatch.exe' --mcp");
  expect(windows.cli).toContain('file:///C:/A%20B/');
  expect(JSON.parse(windows.mcp!.json).mcpServers['mirage-dispatch'].command).toBe(exe);
  expect(setupSnippets('win32','x64',true,exe).mcp).toBeUndefined();
  expect(setupSnippets('darwin','arm64',false,binary+'\nabc').mcp).toBeUndefined();
});

it('does not guess paths or a wheel when resources are absent or ambiguous', () => {
  const dir=mkdtempSync(join(tmpdir(),'dispatch-setup-'));
  try {
    const exe=join(dir,process.platform==='win32'?'mirage-dispatch.exe':'mirage-dispatch');
    expect(dispatchSetup(dir).mcp).toBeUndefined();
    expect(dispatchSetup(dir).cli).toBeUndefined();
    writeFileSync(exe,''); chmodSync(exe,0o755);
    writeFileSync(join(dir,wheel),'');
    expect(dispatchSetup(dir).mcp?.claude).toContain('claude mcp add');
    expect(dispatchSetup(dir).cli).toContain(wheel);
    writeFileSync(join(dir,wheel.replace('rc3','rc4')),'');
    expect(dispatchSetup(dir).cli).toBeUndefined();
    expect(dispatchSetup('relative').mcp).toBeUndefined();
  } finally {rmSync(dir,{recursive:true,force:true});}
});

it.each(['zh','en'] as const)('separates installation from verification in %s', lang => {
  const render=(data: typeof setup | null) => renderToStaticMarkup(h(I18nContext.Provider,{value:lang},
    h(DispatchConnect,{setup:data,busy:false,check:vi.fn()})));
  const page=render(setup);
  expect(page).not.toMatch(/源码|source checkout|agent-dispatch init|data-verified/);
  expect(page).toContain('data-connect-check="mcp"');
  expect(page).toContain('data-copy-setup');
  expect(page).toContain('data-connect="cli"');
  expect(page).toContain(lang==='zh'?'在终端运行':'Run in Terminal');
  expect(page).toContain(lang==='zh'?'发到 Agent 新对话':'Send in a new agent chat');
  expect(render(null)).not.toContain('data-copy-setup');
  const code='ab'.repeat(12);
  expect(verificationPrompt(code,lang==='zh','mcp')).not.toContain('agent-dispatch verify');
  expect(verificationPrompt(code,lang==='zh','cli')).not.toContain('dispatch_verify');
});
