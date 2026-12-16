import { useEffect, useState } from 'react';
import type { DispatchFilter, DispatchKind, RecordEntry } from './api/client';
import type { Page } from './components/Workspace';

export function useNavigation(desk: boolean) {
  const [page, setPage] = useState<Page>(() => {
    const saved = typeof localStorage !== 'undefined' ? localStorage.getItem('mirage-start-page') : null;
    if (saved === 'home' && desk) return 'home';
    if (saved === 'ecosystem' && window.mirageDesktop?.agents) return 'ecosystem';
    return window.mirageDesktop?.agents ? 'ecosystem' : desk ? 'home' : 'routing';
  });
  const [dispatchOpen, showDispatch] = useState(false);
  const [editorDraft, setEditorDraft] = useState<{ kind: DispatchKind; text?: string }>();
  const [queueTarget, setQueueTarget] = useState<{ id?: string; filter: DispatchFilter }>();
  const [selectedSlot, setSelectedSlot] = useState('');
  const [inspectId, setInspectId] = useState('');
  const compose = (kind: DispatchKind = 'prompt', text?: string) => {
    setEditorDraft({kind, text:text ?? ''});
    setPage('dispatch');
  };
  const showQueue = (id?: string, filter: DispatchFilter = 'all') => {
    setQueueTarget({id, filter});
    setPage('queue');
  };
  useEffect(() => {
    // Never retain a copied task's text outside the editor after leaving it.
    if (page !== 'dispatch') setEditorDraft(undefined);
    if (page !== 'queue') setQueueTarget(undefined);
  }, [page]);
  const inspectRequest = (r: RecordEntry) => {
    setSelectedSlot(r.slotId);
    setInspectId(r.id);
    setPage('inspector');
  };
  return {
    page, setPage,
    dispatchOpen, showDispatch,
    editorDraft, setEditorDraft,
    queueTarget,
    selectedSlot, setSelectedSlot,
    inspectId, setInspectId,
    compose, showQueue, inspectRequest,
  };
}
