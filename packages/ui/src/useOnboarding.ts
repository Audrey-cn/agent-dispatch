import { useCallback, useEffect, useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import type { Routes, Upstream } from './api/client';
import type { Page } from './components/Workspace';
import { afterGuideForm, initialGuide, saveGuide, modelProgress, type GuideAction, type GuideMode, type GuidePath } from './onboarding';

export function useOnboarding({
  tray,
  upstreams,
  routes,
  selectedSlot,
  setPage,
  setSelectedSlot,
  setEditor,
  setAddingProvider,
}: {
  tray: boolean;
  upstreams: Upstream[];
  routes: Routes;
  selectedSlot: string;
  setPage: Dispatch<SetStateAction<Page>>;
  setSelectedSlot: Dispatch<SetStateAction<string>>;
  setEditor: Dispatch<SetStateAction<string | null>>;
  setAddingProvider: Dispatch<SetStateAction<boolean | 'import' | { id: string }>>;
}) {
  const [guide, setGuide] = useState(() => initialGuide(localStorage));
  const goGuide = useCallback((path: GuidePath, mode: GuideMode) => {
    saveGuide(localStorage, mode === 'hidden' ? null : path);
    setGuide({path, mode, fresh:false});
  }, []);
  const pauseGuide = useCallback(() => {
    setGuide(previous => previous.mode === 'hidden' ? previous : {...previous, mode:'minimized', fresh:false});
  }, []);
  const [initialHighlight, setInitialHighlight] = useState<string | null>();
  const resolveStartup = useCallback((version: string | null) => {
    setInitialHighlight(version);
    if (version) {
      // The desktop has an earlier version on disk, even if Web Storage was cleared.
      localStorage.setItem('dispatch-welcome-seen', '1');
      setGuide(current => current.fresh ? {...current, mode:'hidden', fresh:false} : current);
    }
  }, []);
  useEffect(() => {
    if (!tray && guide.mode === 'minimized') saveGuide(localStorage, guide.path);
  }, [guide.mode, guide.path, tray]);
  // Re-evaluate against the current gateway snapshot, including after a reload.
  const progress = useMemo(() => modelProgress(upstreams, routes, selectedSlot),
    [upstreams, routes, selectedSlot]);
  const startModels = useCallback(() => {
    const next = modelProgress(upstreams, routes, selectedSlot);
    if (next.step === 'ready') {
      goGuide('models', 'ready');
    } else if (next.step === 'slot') {
      goGuide('models', 'slot');
      setPage('routing');
      setEditor('');
    } else {
      const repair = next.provider;
      setPage('upstreams');
      // A complete but inactive import needs explicit verification on its row.
      goGuide('models', repair?.repair?.length === 0 ? 'minimized' : 'provider');
      setAddingProvider(repair ? {id:repair.id} : true);
    }
  }, [upstreams, routes, selectedSlot, goGuide, setPage, setEditor, setAddingProvider]);
  const guideFormClosed = (saved: boolean) => {
    setGuide(previous => afterGuideForm(previous,saved));
  };
  useEffect(() => {
    if (guide.mode !== 'advance') return;
    if (progress.step === 'slot' || progress.step === 'ready' || progress.provider?.repair?.length === 0) startModels();
    else goGuide('models','minimized');
  }, [guide, progress, startModels, goGuide, setPage]);
  const guideAction = (action: GuideAction) => {
    if (action === 'resume') {
      action = guide.path === 'welcome' ? 'back' : guide.path;
    }
    if (action === 'back') return goGuide('welcome','modal');
    if (action === 'later') return goGuide(guide.path, 'minimized');
    if (action === 'import') {
      goGuide('import','import');
      setPage('upstreams');
      setAddingProvider('import');
      return;
    }
    if (action === 'models') {
      return startModels();
    }
    if (action === 'test' && progress.slot) {
      goGuide(guide.path, 'minimized');
      setPage('routing');
      setSelectedSlot(progress.slot.slotId);
      return;
    }
    if (action === 'clients') setPage('ecosystem');
    if (action === 'api') setPage('client-manual');
    if (action === 'finish') setPage('routing');
    goGuide('welcome','hidden');
  };
  return {
    guide,
    goGuide,
    pauseGuide,
    initialHighlight,
    resolveStartup,
    progress,
    startModels,
    guideFormClosed,
    guideAction,
  };
}
