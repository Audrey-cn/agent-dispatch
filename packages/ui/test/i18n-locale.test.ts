import { describe, expect, it } from 'vitest';
import { detectLang } from '../src/i18n';
import { resolveDesktopLanguage } from '../../../apps/desktop/src/locale';

describe('locale-aware default language', () => {
  it('defaults desktop language to English outside Chinese locales', () => {
    expect(resolveDesktopLanguage(null, { LANG: 'en_US.UTF-8' })).toBe('en');
    expect(resolveDesktopLanguage(null, { LANG: 'C.UTF-8' })).toBe('en');
    expect(resolveDesktopLanguage(null, { LANG: 'C' })).toBe('en');
    expect(resolveDesktopLanguage(null, { LC_ALL: 'fr_FR.UTF-8', LANG: 'zh_CN.UTF-8' })).toBe('en');
    expect(resolveDesktopLanguage(null, { LC_MESSAGES: 'ja_JP.UTF-8', LANG: 'zh_CN.UTF-8' })).toBe('en');
    expect(resolveDesktopLanguage(null, { LANGUAGE: 'en_US:zh_CN' })).toBe('en');
    expect(resolveDesktopLanguage(null, {}, 'en-US')).toBe('en');
    expect(resolveDesktopLanguage(null, {})).toBe('en');
  });

  it('keeps Chinese as default in Chinese locales', () => {
    expect(resolveDesktopLanguage(null, { LANG: 'zh_CN.UTF-8' })).toBe('zh');
    expect(resolveDesktopLanguage(null, { LC_ALL: 'zh_TW.UTF-8', LANG: 'en_US.UTF-8' })).toBe('zh');
    expect(resolveDesktopLanguage(null, { LANGUAGE: 'zh_HK:en_US' })).toBe('zh');
    expect(resolveDesktopLanguage(null, {}, 'zh-Hans-CN')).toBe('zh');
  });

  it('honors explicit saved language preference over system locale', () => {
    expect(resolveDesktopLanguage('zh\n', { LANG: 'en_US.UTF-8' }, 'en-US')).toBe('zh');
    expect(resolveDesktopLanguage('en', { LANG: 'zh_CN.UTF-8' }, 'zh-CN')).toBe('en');
  });

  it('resolves UI language with saved -> desktop POSIX -> browser -> English fallback', () => {
    expect(detectLang('zh', 'en', ['en-US'])).toBe('zh');
    expect(detectLang('en', 'zh', ['zh-CN'])).toBe('en');
    expect(detectLang(null, 'en', ['zh-CN'])).toBe('en');
    expect(detectLang(null, 'zh', ['en-US'])).toBe('zh');
    expect(detectLang(null, undefined, ['zh-CN', 'en-US'])).toBe('zh');
    expect(detectLang(null, undefined, ['en-US'])).toBe('en');
    expect(detectLang(null, undefined, ['de-DE'])).toBe('en');
    expect(detectLang(null, undefined, [])).toBe('en');
  });
});
