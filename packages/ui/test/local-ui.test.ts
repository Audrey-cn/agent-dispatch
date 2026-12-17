import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { isLocalUiUrl } from '../../../apps/desktop/src/local-ui';

it('accepts only the packaged UI file or the configured dev origin', () => {
  const index = join(tmpdir(), 'dispatch-local-ui', 'resources', 'ui', 'index.html');
  const fileUrl = pathToFileURL(index).href;
  expect(isLocalUiUrl(fileUrl, { index })).toBe(true);
  expect(isLocalUiUrl(fileUrl + '#/dispatch', { index })).toBe(true);
  expect(isLocalUiUrl(pathToFileURL(join(tmpdir(), 'dispatch-local-ui', 'passwd')).href, { index })).toBe(false);
  expect(isLocalUiUrl('https://example.com', { index })).toBe(false);
  expect(isLocalUiUrl('not a url', { index })).toBe(false);
  const devUrl = 'http://127.0.0.1:5173/';
  expect(isLocalUiUrl('http://127.0.0.1:5173/?mode=deck#dispatch', { devUrl, index })).toBe(true);
  expect(isLocalUiUrl('https://example.com/', { devUrl, index })).toBe(false);
  expect(isLocalUiUrl(fileUrl, { devUrl, index })).toBe(false);
});
