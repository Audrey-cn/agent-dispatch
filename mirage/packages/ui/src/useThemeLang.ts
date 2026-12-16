import { useEffect, useState } from 'react';
import { getDict, loadLang, saveLang, type Lang } from './i18n';

export function useThemeLang(tray: boolean) {
  const [theme, setTheme] = useState(
    () =>
      localStorage.getItem('mirage-theme') ||
      (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'),
  );
  const [lang, setLang] = useState<Lang>(loadLang);
  const t = getDict(lang);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('mirage-theme', theme);
  }, [theme]);
  useEffect(() => {
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
    saveLang(lang);
  }, [lang]);
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === 'mirage-lang') setLang(loadLang());
      if (event.key === 'mirage-theme' && event.newValue) setTheme(event.newValue);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);
  useEffect(() => {
    if (!tray) void window.mirageDesktop?.setLanguage?.(lang);
  }, [lang, tray]);
  return { theme, setTheme, lang, setLang, t };
}
