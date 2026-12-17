import { it, expect } from 'vitest';
import * as updates from '../../../apps/desktop/src/updates';

const base = {
  available: true,
  ready: false,
  latest: '1.2.3',
  active: 0,
  idleMs: 180000,
  autoCheckUpdates: true,
  autoDownload: true,
  online: true,
};
it('waits for three quiet minutes and respects network and preferences', () => {
  expect(updates.shouldPrefetch).toBeTypeOf('function');
  expect(updates.shouldPrefetch(base)).toBe(true);
  for (const patch of [
    { active: 1 },
    { idleMs: 179999 },
    { online: false },
    { ready: true },
    { skippedUpdateVersion: '1.2.3' },
    { autoDownload: false },
    { autoCheckUpdates: false },
    { available: false },
  ]) {
    expect(updates.shouldPrefetch({ ...base, ...patch })).toBe(false);
  }
  expect(updates.shouldPrefetch({ ...base, skippedUpdateVersion: '1.2.2' })).toBe(true);
});
it('shows highlights only on a stable upgrade', () => {
  expect(updates.shouldShowHighlights).toBeTypeOf('function');
  for (const previous of [undefined, '1.2.3', '1.3.0', 'junk'])
    expect(updates.shouldShowHighlights('1.2.3', previous)).toBe(false);
  expect(updates.shouldShowHighlights('1.2.3', '1.2.2')).toBe(true);
});
it('extracts only plain localized bullet text from release notes', () => {
  expect(updates.releaseHighlights).toBeTypeOf('function');
  expect(
    updates.releaseHighlights('## Dispatch\n- 改进一\n\n## English\n- Improvement\n\n[Changelog](url)'),
  ).toEqual({ zh: ['改进一'], en: ['Improvement'] });
});
it('rejects portable and non-user Windows installations for automatic replacement', async () => {
  const { windowsInstallPath } = await import('../../../apps/desktop/src/windows-update');
  const local = 'C:/Users/demo/AppData/Local';
  expect(windowsInstallPath(local + '/Programs/dispatch/Dispatch.exe', local, false)).toBe(true);
  expect(windowsInstallPath(local + '/Programs/dispatch/Dispatch.exe', local, true)).toBe(false);
  expect(windowsInstallPath('C:/Program Files/Dispatch/Dispatch.exe', local, false)).toBe(false);
  expect(windowsInstallPath(local + '/Temp/Dispatch.exe', local, false)).toBe(false);
});
