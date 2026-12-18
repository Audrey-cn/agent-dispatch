import { expect, it, vi } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { appendFile, copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { windowsInstallPath, windowsSwapScript } from '../../../apps/desktop/src/windows-update';
import { waitForInstaller } from '../../../apps/desktop/src/update-handoff';

it('only auto-updates Dispatch installations under the local Programs folder', () => {
  const local = 'C:/Users/Fixture/AppData/Local';
  for (const folder of ['Dispatch', '@dispatchdesktop'])
    expect(windowsInstallPath(local + '/Programs/' + folder + '/Dispatch.exe', local, false)).toBe(true);
  for (const exe of ['D:/Dispatch.exe', local + '/Programs/OtherApp/Dispatch.exe', 'Dispatch.exe'])
    expect(windowsInstallPath(exe, local, false)).toBe(false);
});

it.each(['READY\n', 'READY\r\n', 'NOT READY\r\n', 'silent', 'exit'])(
  'requires an explicit installer acknowledgement before quitting (%j)',
  async response => {
    const program = response === 'exit' ? 'process.exit(2)' :
      'setInterval(() => {}, 1000);' +
      (response === 'silent' ? '' : 'process.stdout.write(' + JSON.stringify(response) + ');');
    const helper = spawn(process.execPath, ['-e', program], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
    try {
      const handoff = waitForInstaller(helper, response === 'silent' ? 100 : 5000);
      if (response.startsWith('READY')) await expect(handoff).resolves.toBeUndefined();
      else await expect(handoff).rejects.toThrow();
    } finally {
      if (!helper.killed && helper.exitCode === null) helper.kill();
    }
  },
);

// Test the real waiting and restart helper without changing an installed application.
it.runIf(process.platform === 'win32').each(['ok', 'modified', 'failed', 'startup-failed', 'no-recovery'])(
  'runs a Windows handoff fixture: %s',
  async (outcome) => {
    const root = await mkdtemp(join(tmpdir(), 'Dispatch test '));
    const source = join(root, 'fixture.cs');
    const installer = join(root, 'Setup fixture.exe');
    const folder = join(root, 'app');
    const stage = join(root, '.dispatch-update-fixtur');
    await mkdir(folder);
    await mkdir(stage);
    const old = join(folder, 'Previous.exe');
    const log = join(root, 'calls.txt');
    const compiler = join(process.env.SystemRoot!, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    const parent = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { windowsHide: true });
    try {
      // Launch a real executable, like NSIS. A .cmd association can reinterpret /S
      // and file names containing spaces before the fixture ever sees the arguments.
      await writeFile(
        source,
        `
        using System;
        using System.IO;
        class Fixture {
          static int Main(string[] args) {
            File.AppendAllText(Environment.GetEnvironmentVariable("DISPATCH_LOG"),
              String.Join(" ", args) + Environment.NewLine);
            if (args.Length > 0 && args[0].StartsWith("--dispatch-update=")) {
              if (Environment.GetEnvironmentVariable("DISPATCH_OUTCOME") == "startup-failed") return 1;
              File.WriteAllText(Path.Combine(Environment.GetEnvironmentVariable("DISPATCH_STAGE"), "ready"), "ok");
              return 0;
            }
            if (args.Length > 0 && args[0] == "/S" && Environment.GetEnvironmentVariable("DISPATCH_OUTCOME") == "failed") {
              File.Delete(Environment.GetEnvironmentVariable("DISPATCH_ORIGINAL"));
              return 1;
            }
            return 0;
          }
        }`,
      );
      execFileSync(compiler, ['/nologo', '/target:exe', '/out:' + installer, source], { windowsHide: true });
      if (outcome !== 'no-recovery') await copyFile(installer, old);
      const body = await readFile(installer);
      const child = spawn(
        'powershell.exe',
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          windowsSwapScript.replace(
            '} catch {',
            '} catch { [Console]::Error.WriteLine($_.Exception.Message)',
          ),
        ],
        {
          windowsHide: true,
          cwd: root,
          env: {
            ...process.env,
            // A parent shell may not expose the Windows PowerShell utility module.
            PSModulePath: root,
            DISPATCH_PARENT: String(parent.pid),
            DISPATCH_INSTALLER: installer,
            DISPATCH_DIGEST: createHash('sha256').update(body).digest('hex'),
            DISPATCH_ORIGINAL: old,
            DISPATCH_STAGE: stage,
            DISPATCH_LOG: log,
            DISPATCH_OUTCOME: outcome,
          },
        },
      );
      let diagnostic = '';
      child.stderr.on('data', (chunk) => (diagnostic += String(chunk)));
      const closed = once(child, 'exit');
      if (outcome === 'no-recovery') {
        await expect(waitForInstaller(child)).rejects.toThrow();
        await expect(readFile(log)).rejects.toMatchObject({ code: 'ENOENT' });
        expect(parent.exitCode).toBeNull();
        return;
      }
      await waitForInstaller(child);
      await expect(readFile(log)).rejects.toMatchObject({ code: 'ENOENT' });
      if (outcome === 'modified') await appendFile(installer, 'changed');
      parent.kill();
      expect((await closed)[0], diagnostic).toBe(outcome === 'ok' ? 0 : 4);
      const args = '/S --updated /D=' + folder;
      const expected =
        outcome === 'ok'
          ? [args, '--dispatch-update=.dispatch-update-fixtur']
          : outcome === 'failed'
            ? [args, '--dispatch-install-failed']
            : outcome === 'startup-failed'
              ? [args, '--dispatch-update=.dispatch-update-fixtur', '--dispatch-install-failed']
              : ['--dispatch-install-failed'];
      expect(await readFile(old)).toEqual(body);
      await vi.waitFor(async () =>
        expect((await readFile(log, 'utf8')).trim().split(/\r?\n/)).toEqual(expected),
      );
    } finally {
      if (!parent.killed) parent.kill();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  },
  30000,
);
