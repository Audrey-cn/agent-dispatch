import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
// @ts-expect-error build-only JavaScript
import { assertSafeNsisUserPath } from '../../../scripts/nsis-path-check.mjs';

it('verifies the upstream bounded path copying on the pinned installer template', () => {
  const require = createRequire(import.meta.url);
  const template = readFileSync(join(dirname(require.resolve('app-builder-lib/package.json')), 'templates/nsis/multiUser.nsh'), 'utf8');
  expect(() => assertSafeNsisUserPath(template)).not.toThrow();
  expect(template).toContain('ReadRegStr $perUserInstallationFolder');
  expect(template).toContain('StdUtils.GetParameter');
  const unsafe = template.replace('KERNEL32::lstrcpynW', 'KERNEL32::lstrcpyW');
  expect(() => assertSafeNsisUserPath(unsafe)).toThrow();
});
