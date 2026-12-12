import { spawn } from 'node:child_process';
import { win32, dirname, join, basename } from 'node:path';
import { lstat } from 'node:fs/promises';
import { installer, newer, type VerifiedDownload } from './updates.js';

export function windowsInstallPath(exe: string, local: string | undefined, portable: boolean) {
  if (!local || portable) return false;
  const parts = win32.relative(win32.join(local, 'Programs'), exe).split(win32.sep);
  return parts.length === 2 && parts[0] !== '..' && parts[1]?.toLowerCase() === 'mirage.exe';
}

export async function installedWindowsApp() {
  if (
    process.platform !== 'win32' ||
    process.arch !== 'x64' ||
    !windowsInstallPath(process.execPath, process.env.LOCALAPPDATA, !!process.env.PORTABLE_EXECUTABLE_FILE)
  )
    return false;
  return lstat(join(dirname(process.execPath), 'Uninstall Mirage.exe')).then(
    (s) => s.isFile(),
    () => false,
  );
}

// The helper acknowledges startup before the gateway exits. All paths are data,
// never PowerShell source. NSIS handles the installed user's shortcuts and relaunch.
export const windowsSwapScript = `
$ErrorActionPreference = 'Stop'
$parent = Get-Process -Id ([int]$env:MIRAGE_PARENT)
$setup = $env:MIRAGE_INSTALLER
$exe = $env:MIRAGE_ORIGINAL
if (!(Test-Path -LiteralPath $setup -PathType Leaf)) { exit 2 }
[Console]::WriteLine('READY')
if (!$parent.WaitForExit(60000)) { exit 3 }
try {
  # Use the framework directly. The caller may have a module path from PowerShell 7.
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $stream = [System.IO.File]::OpenRead($setup)
    try {
      $digest = [System.BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '')
    } finally { $stream.Dispose() }
  } finally { $sha.Dispose() }
  if ($digest -ne $env:MIRAGE_DIGEST) { throw 'Installer changed' }
  $proc = Start-Process -FilePath $setup -ArgumentList '/S','--updated','--force-run' -PassThru
  $proc.WaitForExit()
  if ($proc.ExitCode -ne 0) { throw 'Install failed' }
} catch {
  if (Test-Path -LiteralPath $exe -PathType Leaf) { Start-Process -FilePath $exe -ArgumentList '--mirage-install-failed' }
  exit 4
}
`;

export async function launchWindowsUpdate(download: VerifiedDownload, current: string) {
  if (
    !(await installedWindowsApp()) ||
    !newer(download.version, current) ||
    basename(download.file) !== installer(download.version, 'win32', 'x64')
  )
    throw Error('Invalid Windows update');
  const powershell = join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const child = spawn(
    powershell,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', windowsSwapScript],
    {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: {
        ...process.env,
        MIRAGE_PARENT: String(process.pid),
        MIRAGE_INSTALLER: download.file,
        MIRAGE_DIGEST: download.digest,
        MIRAGE_ORIGINAL: process.execPath,
      },
    },
  );
  try {
    await new Promise<void>((ok, fail) => {
      const timer = setTimeout(() => fail(Error('Installer startup timed out')), 15000);
      const done = (e?: Error) => {
        clearTimeout(timer);
        if (e) fail(e);
        else ok();
      };
      child.once('error', done);
      child.once('exit', () => done(Error('Installer stopped')));
      let data = '';
      child.stdout.on('data', (chunk) => {
        data += chunk;
        if (data.includes('READY')) done();
      });
    });
  } catch (e) {
    child.kill();
    throw e;
  } finally {
    child.stdout.destroy();
    child.unref();
  }
}
