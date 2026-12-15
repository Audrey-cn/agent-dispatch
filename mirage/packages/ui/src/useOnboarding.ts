import { useCallback, useEffect, useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import type { Routes, Upstream } from './api/client';
import type { Page } from './components/Workspace';
import { afterGuideForm, initialGuide, saveGuide, modelProgress, type GuideAction, type GuideMode, type GuidePath } from './onboarding';

export function useOnboarding({
  desk,
  tray,
  upstreams,
  routes,
  selectedSlot,
  setPage,
  setSelectedSlot,
  setEditor,
  setAddingProvider,
}: {
  desk: boolean;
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
      localStorage.setItem('mirage-welcome-seen', '1');
      setGuide(current => current.fresh ? {...current, mode:'hidden', fresh:false} : current);
    }
  }, []);
  useEffect(() => {
    if (!tray && guide.mode === 'minimized') saveGuide(localStorage, guide.path);
  }, [guide.mode, guide.path, tray]);
  // Re-evaluate against the current gateway snapshot, including after a reload.
  const progress = useMemo(() => modelProgress(upstreams, routes, guide.path === 'dispatch-models', selectedSlot),
    [upstreams, routes, guide.path, selectedSlot]);
  const startModels = useCallback((path: 'models' | 'dispatch-models', addAnother = false) => {
    const next = modelProgress(upstreams, routes, path === 'dispatch-models', selectedSlot);
    if (next.step === 'ready' && !addAnother) {
      goGuide(path, 'ready');
    } else if (next.step === 'slot' || next.step === 'ready') {
      goGuide(path, 'slot');
      setPage('routing');
      setEditor('');
    } else {
      const repair = next.provider;
      setPage('upstreams');
      // A complete but inactive import needs explicit verification on its row.
      goGuide(path, repair?.repair?.length === 0 ? 'minimized' : 'provider');
      setAddingProvider(repair ? {id:repair.id} : true);
    }
  }, [upstreams, routes, selectedSlot, goGuide]);
  const guideFormClosed = (saved: boolean) => {
    setGuide(previous => afterGuideForm(previous,saved));
  };
  useEffect(() => {
    if (guide.mode !== 'advance') return;
    const path = guide.path === 'dispatch-models' ? 'dispatch-models' : 'models';
    if (progress.step === 'slot' || progress.step === 'ready' || progress.provider?.repair?.length === 0) startModels(path);
    else goGuide(path,'minimized');
  }, [guide, progress, startModels, goGuide]);
  useEffect(() => {
    if (!desk || tray) return;
    const setup = () => startModels('dispatch-models',true);
    const connected = () => {
      if (guide.path === 'dispatch' || guide.path === 'dispatch-models' ||
          (guide.path === 'welcome' && guide.mode === 'minimized')) goGuide('welcome','hidden');
    };
    window.addEventListener('mirage-setup-model', setup);
    window.addEventListener('mirage-agent-connected', connected);
    return () => {
      window.removeEventListener('mirage-setup-model', setup);
      window.removeEventListener('mirage-agent-connected', connected);
    };
  }, [desk, tray, guide.path, guide.mode, startModels, goGuide]);
  const guideAction = (action: GuideAction) => {
    if (action === 'resume') {
      if (guide.path === 'dispatch-models') return startModels('dispatch-models');
      action = guide.path === 'welcome' ? 'back' : guide.path;
    }
    if (action === 'back') return goGuide('welcome','modal');
    if (action === 'later') return goGuide(guide.path, 'minimized');
    if (action === 'dispatch' || action === 'return-dispatch') {
      localStorage.setItem('mirage-start-page', 'home');
      void window.mirageDesktop?.setPrefs?.({ startPage: 'home' }).catch(() => {});
      goGuide('welcome', 'hidden');
      setPage('home');
      return;
    }
    if (action === 'import') {
      goGuide('import','import');
      setPage('upstreams');
      setAddingProvider('import');
      return;
    }
    if (action === 'models') {
      localStorage.setItem('mirage-start-page', 'ecosystem');
      void window.mirageDesktop?.setPrefs?.({ startPage: 'ecosystem' }).catch(() => {});
      return startModels('models');
    }
    if (action === 'test' && progress.slot) {
      // Only open the route's normal confirmation, never issue a probe here.
      goGuide(guide.path, 'minimized');
      setPage('routing');
      setSelectedSlot(progress.slot.slotId);
      setEditor(progress.slot.slotId);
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
