import { expect, it } from 'vitest';
import { isLocalUiUrl } from '../../../apps/desktop/src/local-ui';

it('accepts only the packaged UI file or the configured dev origin', () => {
  const index = '/app/resources/ui/index.html';
  expect(isLocalUiUrl('file:///app/resources/ui/index.html', { index })).toBe(true);
  expect(isLocalUiUrl('file:///app/resources/ui/index.html#/dispatch', { index })).toBe(true);
  expect(isLocalUiUrl('file:///etc/passwd', { index })).toBe(false);
  expect(isLocalUiUrl('https://example.com', { index })).toBe(false);
  expect(isLocalUiUrl('not a url', { index })).toBe(false);
  const devUrl = 'http://127.0.0.1:5173/';
  expect(isLocalUiUrl('http://127.0.0.1:5173/?mode=deck#dispatch', { devUrl, index })).toBe(true);
  expect(isLocalUiUrl('https://example.com/', { devUrl, index })).toBe(false);
  expect(isLocalUiUrl('file:///app/resources/ui/index.html', { devUrl, index })).toBe(false);
});
