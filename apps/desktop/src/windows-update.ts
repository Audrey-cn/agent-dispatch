import { spawn } from 'node:child_process';
import { win32, dirname, join, basename } from 'node:path';
import { lstat, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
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
  try {
    const directory = dirname(process.execPath);
    const actual = await realpath(directory);
    return actual.toLowerCase() === directory.toLowerCase() &&
      (await lstat(join(directory, 'Uninstall Dispatch.exe'))).isFile();
  } catch { return false; }
}

// Wait for the old process, keep its entire installation, then commit only
// when the new app acknowledges gateway and renderer startup.
export const windowsSwapScript = String.raw`
$ErrorActionPreference = 'Stop'
$parent = Get-Process -Id ([int]$env:DISPATCH_PARENT)
$setup = $env:DISPATCH_INSTALLER
$exe = $env:DISPATCH_ORIGINAL
$stage = $env:DISPATCH_STAGE
$folder = [IO.Path]::GetDirectoryName($exe)
$backup = Join-Path $stage 'previous'
$failed = Join-Path $stage 'failed'
$receipt = Join-Path $stage 'ready'
if (!(Test-Path -LiteralPath $setup -PathType Leaf) -or !(Test-Path -LiteralPath $exe -PathType Leaf) -or
    !(Test-Path -LiteralPath $stage -PathType Container) -or (Test-Path -LiteralPath $backup) -or
    (Test-Path -LiteralPath $receipt)) { exit 2 }
[Console]::WriteLine('READY')
if (!$parent.WaitForExit(60000)) { exit 3 }
$saved = $false
$trial = $null
$registry = @(
  'HKCU\Software\41981143-db68-576c-b29a-4628d09ec441',
  'HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\41981143-db68-576c-b29a-4628d09ec441'
)
$reg = Join-Path $env:SystemRoot 'System32/reg.exe'
try {
  $stream = [System.IO.File]::OpenRead($setup)
  try {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
      $digest = [System.BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '')
    } finally { $sha.Dispose() }
    if ($digest -ne $env:DISPATCH_DIGEST) { throw 'Installer changed' }
    # Copy before running setup. A failed NSIS uninstall or extraction can remove
    # the old executable and any of its resources.
    Copy-Item -LiteralPath $folder -Destination $backup -Recurse -Force
    if (!(Test-Path -LiteralPath (Join-Path $backup ([IO.Path]::GetFileName($exe))) -PathType Leaf)) {
      throw 'Incomplete backup'
    }
    if ($env:DISPATCH_VERSION) {
      for ($i = 0; $i -lt $registry.Length; $i++) {
        # Both keys already exist for a normal per-user NSIS installation.
        & $reg export $registry[$i] (Join-Path $stage "registry-$i.reg") /y /reg:64 | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not save install registration' }
      }
    }
    $saved = $true
    $proc = Start-Process -FilePath $setup -ArgumentList '/S','--updated',('/D=' + $folder) -PassThru
  } finally { $stream.Dispose() }
  $proc.WaitForExit()
  if ($proc.ExitCode -ne 0) { throw 'Install failed' }
  if (!(Test-Path -LiteralPath $exe -PathType Leaf)) { throw 'Installed executable missing' }
  if ($env:DISPATCH_VERSION -and (Get-Item -LiteralPath $exe).VersionInfo.ProductVersion -notin @($env:DISPATCH_VERSION, ($env:DISPATCH_VERSION + '.0'))) {
    throw 'Installed version mismatch'
  }
  $trial = Start-Process -FilePath $exe -ArgumentList ('--dispatch-update=' + [IO.Path]::GetFileName($stage)) -PassThru
  $deadline = [DateTime]::UtcNow.AddSeconds(90)
  while (!(Test-Path -LiteralPath $receipt -PathType Leaf)) {
    if ($trial.HasExited -or [DateTime]::UtcNow -gt $deadline) {
      if (!(Test-Path -LiteralPath $receipt -PathType Leaf)) { throw 'Updated application did not start' }
      break
    }
    Start-Sleep -Milliseconds 250
  }
  Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
} catch {
  if ($trial -and !$trial.HasExited) {
    & (Join-Path $env:SystemRoot 'System32/taskkill.exe') /PID $trial.Id /T /F | Out-Null
    if (!$trial.WaitForExit(10000)) { exit 5 }
  }
  if ($saved) {
    if (Test-Path -LiteralPath $folder) { Move-Item -LiteralPath $folder -Destination $failed }
    Move-Item -LiteralPath $backup -Destination $folder
    if ($env:DISPATCH_VERSION) {
      for ($i = 0; $i -lt $registry.Length; $i++) {
        & $reg import (Join-Path $stage "registry-$i.reg") /reg:64 | Out-Null
        if ($LASTEXITCODE -ne 0) { exit 6 }
      }
    }
  }
  if (Test-Path -LiteralPath $exe -PathType Leaf) { Start-Process -FilePath $exe -ArgumentList '--dispatch-install-failed' }
  exit 4
}
`;

export async function markWindowsReady(arg: string) {
  const stage = join(dirname(dirname(process.execPath)), arg.split('=')[1]!);
  if ((await lstat(stage)).isDirectory()) await writeFile(join(stage, 'ready'), 'ok', { flag: 'wx', mode: 0o600 });
}

export async function launchWindowsUpdate(download: VerifiedDownload, current: string) {
  if (
    !(await installedWindowsApp()) ||
    !newer(download.version, current) ||
    basename(download.file) !== installer(download.version, 'win32', 'x64')
  )
    throw Error('Invalid Windows update');
  const powershell = join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const stage = await mkdtemp(join(dirname(dirname(process.execPath)), '.dispatch-update-'));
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
        DISPATCH_STAGE: stage,
        DISPATCH_VERSION: download.version,
      },
    },
  );
  try { await waitForInstaller(child); }
  catch (error) { await rm(stage, { recursive: true, force: true }); throw error; }
}
