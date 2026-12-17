import { useCallback, useEffect, useRef, useState } from 'react';
import type { Page } from './components/Workspace';
import type { Lang } from './i18n';

export function useToast(page: Page, lang: Lang) {
  const [toast, setToast] = useState('');
  const toastPage = useRef<Page>(page);
  const [failure, setFailure] = useState('');
  const toastTimer = useRef<number | undefined>(undefined);
  const notify = useCallback(
    (s: string) => {
      window.clearTimeout(toastTimer.current);
      setFailure('');
      toastPage.current = page;
      setToast(s);
      toastTimer.current = window.setTimeout(() => setToast(''), 4000);
    },
    [page],
  );
  const warn = useCallback((message: string) => {
    setToast('');
    setFailure(message);
  }, []);
  useEffect(() => () => window.clearTimeout(toastTimer.current), []);
  useEffect(() => {
    setToast('');
  }, [lang]);
  return { toast, toastPage, failure, setFailure, setToast, notify, warn };
}
