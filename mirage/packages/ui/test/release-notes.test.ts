import { it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { releaseHighlights } from '../../../apps/desktop/src/updates';

it('packages the same bilingual highlights into GitHub and the offline history', () => {
  const { version } = JSON.parse(readFileSync('apps/desktop/package.json', 'utf8'));
  const body = execFileSync(process.execPath, ['scripts/release-notes.mjs', 'v' + version], {
    encoding: 'utf8',
  });
  const history = JSON.parse(readFileSync('packages/ui/src/releases.json', 'utf8'));
  expect(history[0].version).toEqual(version);
  expect(history[0].zh.length).toBeGreaterThan(0);
  expect(history[0].en.length).toEqual(history[0].zh.length);
  expect(releaseHighlights(body)).toEqual({ zh: history[0].zh, en: history[0].en });
  expect(body).toContain('/compare/v' + history[1].version + '...v' + version);
});
