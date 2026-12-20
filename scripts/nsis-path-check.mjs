// Verify the upstream fix in electron-builder #9769 before packaging.
export function assertSafeNsisUserPath(source) {
  const boundedCopy = [
    'Push $1',
    'Push $2',
    'StrCpy $2 0',
    'System::Call \'SHELL32::SHGetKnownFolderPath(g "${FOLDERID_UserProgramFiles}", i ${KF_FLAG_CREATE}, p 0, *p .r2)i.r1\'',
    '${If} $1 == 0',
    "System::Call 'KERNEL32::lstrcpynW(w .r0, p r2, i ${NSIS_MAX_STRLEN})p'",
    '${endif}',
    '${If} $2 != 0',
    "System::Call 'OLE32::CoTaskMemFree(p r2)'",
    '${endif}',
    'Pop $2',
    'Pop $1',
  ].join('\n');
  const normalized = source.split(/\r?\n/).map(line => line.trim())
    .filter(line => !line.startsWith('#')).join('\n');
  if (!normalized.includes(boundedCopy) || normalized.includes("System::Call '*$2(&w")) {
    throw Error('NSIS UserProgramFiles template changed; review the upstream bounded-copy fix');
  }
}
