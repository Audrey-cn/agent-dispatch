import { createElement as h, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import type { ResearchStatus } from '../src/api/client';
import { Research, ResearchInvite, ResearchProgress, researchBridge } from '../src/components/Research';
import WelcomeModal, { type OnboardingMode } from '../src/components/WelcomeModal';
import { I18nContext } from '../src/i18n';

const html = (node: ReactNode, value: 'zh' | 'en' = 'zh') =>
  renderToStaticMarkup(h(I18nContext.Provider, { value }, node));

function fixture() {
  const desktop = {
    openDeck: vi.fn(), getConnection: vi.fn(),
    researchStatus: vi.fn(), researchChoose: vi.fn(), researchExport: vi.fn(),
  };
  vi.stubGlobal('window', { mirageDesktop: desktop });
  const getItem = vi.fn().mockReturnValue('1');
  vi.stubGlobal('localStorage', { getItem, setItem: vi.fn() });
  return { desktop, getItem };
}

afterEach(() => vi.unstubAllGlobals());

it('omits all three surfaces without a complete desktop bridge', () => {
  const { desktop } = fixture();
  for (const method of ['researchChoose', 'researchStatus', 'researchExport'] as const) {
    const partial = { ...desktop, [method]: undefined };
    vi.stubGlobal('window', { mirageDesktop: partial });
    expect(researchBridge(partial)).toBeUndefined();
    for (const surface of ['welcome', 'upgrade', 'settings'] as const)
      expect(html(h(Research, { surface }))).toBe('');
  }
});

it('consults the welcome marker only for fresh setup, never for updates or reopened setup', () => {
  const { desktop, getItem } = fixture();
  const noop = vi.fn();
  const guide = (mode: OnboardingMode, newSetup: boolean, hasSlots = false) =>
    html(h(WelcomeModal, {
      mode, newSetup, onModeChange: noop, onDismissForever: noop, onNavigate: noop,
      onEnableBridge: noop, setLang: noop, progress: { hasSlots, hasUpstreams: false, isBridged: false },
    }));
  for (const mode of ['floating', 'minimized', 'hidden'] as const) guide(mode, true);
  guide('modal', false);
  guide('modal', true, true);
  html(h(Research, { surface: 'upgrade' }));
  html(h(Research, { surface: 'settings' }));
  expect(getItem).not.toHaveBeenCalled();
  guide('modal', true);
  expect(getItem).toHaveBeenCalledExactlyOnceWith('mirage-research-welcome-seen');
  expect(desktop.researchChoose).not.toHaveBeenCalled();
  expect(desktop.researchExport).not.toHaveBeenCalled();
});

it.each(['zh', 'en'] as const)('keeps consent unchecked and separate from navigation in %s', (lang) => {
  const enable = vi.fn();
  for (const surface of ['welcome', 'upgrade'] as const) {
    const invitation = html(h(ResearchInvite, { surface, busy: false, enable }), lang);
    expect(invitation).toContain('type="checkbox"');
    expect(invitation).not.toContain('checked=""');
    expect(invitation).toMatch(/data-research="enable"[^>]*disabled/);
    expect(invitation).toContain(lang === 'zh' ? '不自动上传' : 'automatic uploads');
    expect(invitation).toContain(lang === 'zh' ? '任一组不足 5 条' : 'fewer than 5');
    expect(invitation).toContain('00:00 UTC');
  }
  expect(enable).not.toHaveBeenCalled();
});

it.each(['zh', 'en'] as const)('discloses scope, withdrawal and retention before opting in (%s)', (lang) => {
  const { desktop } = fixture();
  const text = html(h(Research, { surface: 'settings' }), lang);
  const phrases = lang === 'zh'
    ? ['同意后', '无法衡量回答质量', '只保留本期和上期', '关闭后清除本机样本', '已另存的文件由你管理', '一次性随机编号']
    : ['After opt-in', 'does not measure answer quality', 'current and previous', 'clears local samples', 'You manage files', 'one-time random ID'];
  for (const phrase of phrases) expect(text).toContain(phrase);
  expect(desktop.researchChoose).not.toHaveBeenCalled();
});

it.each(['zh', 'en'] as const)('distinguishes the current estimate from a complete week in %s', (lang) => {
  const save = vi.fn();
  const progress = (overrides: Partial<ResearchStatus>) => html(h(ResearchProgress, {
    status: {
      state: 'collecting', enabled: true, sampleSize: 19, localRate: '60-79%',
      nextAt: Date.UTC(2026, 11, 24), ...overrides,
    },
    busy: false, refresh: vi.fn(), save,
  }), lang);
  expect(progress({})).toContain('2026-12-24 00:00 UTC');
  expect(progress({})).not.toContain('60-79%');
  expect(progress({ sampleSize: 20 })).toContain('60-79%');
  expect(progress({ sampleSize: 50, localRate: 'suppressed' })).toContain(lang === 'zh' ? '比例已隐藏' : 'Hidden');
  const preview = { json: '{"period":42}', sha256: 'a'.repeat(64) };
  for (const state of ['collecting', 'insufficient', 'exported'] as const) {
    const text = progress({ state, preview });
    expect(text).not.toContain('data-research="preview"');
    expect(text).not.toContain('data-research="export"');
  }
  const ready = progress({ state: 'ready', preview });
  expect(ready).toContain('data-research="preview"');
  expect(ready).toContain('aria-expanded="false"');
  expect(ready).not.toContain('data-research="export"');
  expect(ready).not.toContain(preview.sha256);
  expect(ready).not.toContain('period');
  expect(save).not.toHaveBeenCalled();
});
