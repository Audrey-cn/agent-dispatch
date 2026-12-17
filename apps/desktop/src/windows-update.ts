import { spawn } from 'node:child_process';
import { win32, dirname, join, basename } from 'node:path';
import { lstat } from 'node:fs/promises';
import { installer, newer, type VerifiedDownload } from './updates.js';
import { waitForInstaller } from './update-handoff.js';

export function windowsInstallPath(exe: string, local: string | undefined, portable: boolean) {
  if (!local || portable || !win32.isAbsolute(local) || !win32.isAbsolute(exe)) return false;
  // The one-click NSIS build uses the sanitized @dispatch/desktop package name.
  const relative = win32.relative(win32.join(local, 'Programs'), exe).toLowerCase();
  return ['dispatch', '@dispatchdesktop'].some(dir => relative === win32.join(dir, 'dispatch.exe'));
}

export async function installedWindowsApp() {
  if (
    process.platform !== 'win32' ||
    process.arch !== 'x64' ||
    !windowsInstallPath(process.execPath, process.env.LOCALAPPDATA, !!process.env.PORTABLE_EXECUTABLE_FILE)
  )
    return false;
  return lstat(join(dirname(process.execPath), 'Uninstall Dispatch.exe')).then(
    (s) => s.isFile(),
    () => false,
  );
}

// The helper acknowledges startup before the gateway exits. All paths are data,
// never PowerShell source. NSIS handles the installed user's shortcuts and relaunch.
export const windowsSwapScript = `
$ErrorActionPreference = 'Stop'
$parent = Get-Process -Id ([int]$env:DISPATCH_PARENT)
$setup = $env:DISPATCH_INSTALLER
$exe = $env:DISPATCH_ORIGINAL
if (!(Test-Path -LiteralPath $setup -PathType Leaf) -or !(Test-Path -LiteralPath $exe -PathType Leaf)) { exit 2 }
[Console]::WriteLine('READY')
if (!$parent.WaitForExit(60000)) { exit 3 }
try {
  # Use the framework directly. The caller may have a module path from PowerShell 7.
  # Hold the read-only handle until the checked executable has been launched.
  $stream = [System.IO.File]::OpenRead($setup)
  try {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
      $digest = [System.BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '')
    } finally { $sha.Dispose() }
    if ($digest -ne $env:DISPATCH_DIGEST) { throw 'Installer changed' }
    $proc = Start-Process -FilePath $setup -ArgumentList '/S','--updated','--force-run' -PassThru
  } finally { $stream.Dispose() }
  $proc.WaitForExit()
  if ($proc.ExitCode -ne 0) { throw 'Install failed' }
} catch {
  if (Test-Path -LiteralPath $exe -PathType Leaf) { Start-Process -FilePath $exe -ArgumentList '--dispatch-install-failed' }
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
        DISPATCH_PARENT: String(process.pid),
        DISPATCH_INSTALLER: download.file,
        DISPATCH_DIGEST: download.digest,
        DISPATCH_ORIGINAL: process.execPath,
      },
    },
  );
  await waitForInstaller(child);
}
