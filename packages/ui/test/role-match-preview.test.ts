import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { DEFAULT_SANITIZER_FLAGS } from '../../core/src/types';
import { matchAuxiliaryKeyword, parseAuxiliaryKeywords } from '../../core/src/router/role-keywords';
import type { AuxiliaryRole, Upstream } from '../src/api/client';
import { previewRoleMatches, RoleMatchPreview } from '../src/components/RoleMatchPreview';

const provider = (id: string, enabled = true): Upstream => ({
  id, name: id, enabled, protocol: 'openai', baseUrl: 'https://fixture.invalid',
  apiKeyMasked: '', hasApiKey: false, sanitizer: DEFAULT_SANITIZER_FLAGS,
});
const role = (id: string, kind: AuxiliaryRole['kind'], matchKeywords?: string[]): AuxiliaryRole => ({
  id, kind, matchKeywords, target: { upstreamId: id, model: id },
});

it('matches literal phrases from mixed delimiters and keeps legacy frontend boundaries', () => {
  expect(parseAuxiliaryKeywords('  release notes， .MD,, 校对， ')).toEqual(['release notes', '.MD', '校对']);
  expect(matchAuxiliaryKeyword(role('docs', 'custom', [' other, 校对，Release Notes']), 'Review the RELEASE NOTES'))
    .toBe('Release Notes');
  expect(matchAuxiliaryKeyword(role('frontend', 'frontend'), 'Use CSS')).toBe('css');
  expect(matchAuxiliaryKeyword(role('frontend', 'frontend'), 'build')).toBeUndefined();
  expect(matchAuxiliaryKeyword(role('frontend', 'frontend', []), 'Use CSS')).toBeUndefined();
  expect(matchAuxiliaryKeyword({ ...role('custom', 'custom'), label: 'CSS' }, 'Use CSS')).toBeUndefined();
});

it('chooses the first enabled text match in group order and keeps later and unavailable matches', () => {
  const roles = [
    role('disabled', 'custom', ['css']), role('vision', 'vision', ['css']),
    role('missing', 'custom', ['css']), role('frontend', 'frontend'), role('later', 'custom', ['CSS']),
  ];
  const upstreams = [provider('disabled', false), provider('vision'), provider('frontend'), provider('later')];
  const { first, remaining } = previewRoleMatches('Use CSS', roles, upstreams);
  expect(first).toMatchObject({ priority: 4, role: { id: 'frontend' }, keyword: 'css' });
  expect(remaining.map(match => [match.priority, match.upstream?.enabled])).toEqual([
    [1, false], [3, undefined], [5, true],
  ]);
  expect(previewRoleMatches('Use CSS', [...roles].reverse(), upstreams).first?.role.id).toBe('later');
  expect(previewRoleMatches('Fallback to primary', roles, upstreams)).toEqual({ first: undefined, remaining: [] });
});

it('renders the preview collapsed with local-only scope and a labeled text input', () => {
  const html = renderToStaticMarkup(createElement(RoleMatchPreview, { roles: [], upstreams: [], zh: true }));
  expect(html).toMatch(/<details class="[^"]+" data-role-match-preview="true">/);
  expect(html).toContain('不发送请求');
  expect(html).toMatch(/<label>输入一句试试<input data-role-match-input="true"/);
  expect(html).toContain('aria-live="polite"');
});
