import { useEffect, useState } from 'react';
import { getDict, loadLang, saveLang, type Lang } from './i18n';

export function useThemeLang(tray: boolean) {
  const [theme, setTheme] = useState(
    () =>
      localStorage.getItem('dispatch-theme') ||
      (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'),
  );
  const [lang, setLang] = useState<Lang>(loadLang);
  const t = getDict(lang);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('dispatch-theme', theme);
  }, [theme]);
  useEffect(() => {
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
    saveLang(lang);
  }, [lang]);
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === 'dispatch-lang') setLang(loadLang());
      if (event.key === 'dispatch-theme' && event.newValue) setTheme(event.newValue);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);
  useEffect(() => {
    if (!tray) void window.dispatchDesktop?.setLanguage?.(lang);
  }, [lang, tray]);
  return { theme, setTheme, lang, setLang, t };
}
