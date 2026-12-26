import { useEffect, useState } from 'react';
import { getDict, loadLang, saveLang, type Lang } from './i18n';

export type AccentId = 'blue' | 'teal' | 'amber' | 'violet' | 'mono';
export const ACCENT_OPTIONS: readonly AccentId[] = ['blue', 'teal', 'amber', 'violet', 'mono'];
export type MastheadMode = 'telemetry' | 'classic';

function loadAccent(): AccentId {
  const value = localStorage.getItem('dispatch-accent');
  return ACCENT_OPTIONS.find(id => id === value) ?? 'blue';
}

function loadMasthead(): MastheadMode {
  return localStorage.getItem('dispatch-masthead') === 'classic' ? 'classic' : 'telemetry';
}

export function useThemeLang(tray: boolean) {
  const [theme, setTheme] = useState(
    () =>
      localStorage.getItem('dispatch-theme') ||
      (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'),
  );
  const [accent, setAccent] = useState(loadAccent);
  const [masthead, setMasthead] = useState(loadMasthead);
  useEffect(() => {
    document.documentElement.dataset.accent = accent;
    localStorage.setItem('dispatch-accent', accent);
  }, [accent]);
  useEffect(() => {
    localStorage.setItem('dispatch-masthead', masthead);
  }, [masthead]);
  useEffect(() => {
    const sync = () => {
      document.documentElement.dataset.motionPaused = String(document.hidden || !document.hasFocus());
    };
    sync();
    window.addEventListener('focus', sync);
    window.addEventListener('blur', sync);
    document.addEventListener('visibilitychange', sync);
    return () => {
      window.removeEventListener('focus', sync);
      window.removeEventListener('blur', sync);
      document.removeEventListener('visibilitychange', sync);
    };
  }, []);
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
      if (event.key === 'dispatch-accent') setAccent(loadAccent());
      if (event.key === 'dispatch-masthead') setMasthead(loadMasthead());
      if (event.key === 'dispatch-lang') setLang(loadLang());
      if (event.key === 'dispatch-theme' && event.newValue) setTheme(event.newValue);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);
  useEffect(() => {
    if (!tray) void window.dispatchDesktop?.setLanguage?.(lang);
  }, [lang, tray]);
  return { theme, setTheme, accent, setAccent, masthead, setMasthead, lang, setLang, t };
}
