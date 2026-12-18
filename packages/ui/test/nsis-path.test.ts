import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
// @ts-expect-error build-only JavaScript
import { safeNsisUserPath } from '../../../scripts/nsis-path-fix.mjs';

it('backports bounded shell path copying on the pinned installer template', () => {
  const require = createRequire(import.meta.url);
  const original = readFileSync(join(dirname(require.resolve('app-builder-lib/package.json')), 'templates/nsis/multiUser.nsh'), 'utf8');
  const fixed = safeNsisUserPath(original);
  expect(fixed).toContain('lstrcpynW');
  expect(fixed).not.toContain('System::Call \'*$2(&w');
  expect(fixed).toContain('CoTaskMemFree');
  expect(fixed).toContain('ReadRegStr $perUserInstallationFolder');
  expect(fixed).toContain('StdUtils.GetParameter');
  expect(() => safeNsisUserPath(fixed)).toThrow();
});
