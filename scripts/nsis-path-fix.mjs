// Backport electron-builder #9769 (a356198), until the pinned builder includes it.
export function safeNsisUserPath(source) {
  const old = [
    'System::Store S',
    '# Win7 has a per-user programfiles known folder and this can be a non-default location',
    'System::Call \'SHELL32::SHGetKnownFolderPath(g "${FOLDERID_UserProgramFiles}", i ${KF_FLAG_CREATE}, p 0, *p .r2)i.r1\'',
    '${If} $1 == 0',
    "System::Call '*$2(&w${NSIS_MAX_STRLEN} .s)'",
    'StrCpy $0 $1',
    "System::Call 'OLE32::CoTaskMemFree(p r2)'",
    '${endif}',
    'System::Store L',
  ].join('\n');
  const fixed = [
    'Push $1',
    'Push $2',
    'StrCpy $2 0',
    'System::Call \'SHELL32::SHGetKnownFolderPath(g "${FOLDERID_UserProgramFiles}", i ${KF_FLAG_CREATE}, p 0, *p .r2)i.r1\'',
    '${If} $1 == 0',
    "  System::Call 'KERNEL32::lstrcpynW(w .r0, p r2, i ${NSIS_MAX_STRLEN})p'",
    '${endif}',
    '${If} $2 != 0',
    "  System::Call 'OLE32::CoTaskMemFree(p r2)'",
    '${endif}',
    'Pop $2',
    'Pop $1',
  ].join('\n');
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const normalized = lines.map(line => line.trim()).join('\n');
  if (normalized.split(old).length !== 2) throw Error('NSIS UserProgramFiles template changed; review upstream fix');
  const start = lines.findIndex(line => line.trim() === 'System::Store S');
  if (lines.slice(start, start + 9).map(line => line.trim()).join('\n') !== old) throw Error('Unexpected NSIS template layout');
  const indent = lines[start].match(/^\s*/)[0];
  lines.splice(start, 9, ...fixed.split('\n').map(line => indent + line));
  return lines.join('\n');
}
