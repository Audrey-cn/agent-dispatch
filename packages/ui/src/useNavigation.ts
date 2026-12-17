import { useState } from 'react';
import type { RecordEntry } from './api/client';
import type { Page } from './components/Workspace';

export function useNavigation() {
  const [page, setPage] = useState<Page>(window.dispatchDesktop?.agents ? 'ecosystem' : 'routing');
  const [selectedSlot, setSelectedSlot] = useState('');
  const [inspectId, setInspectId] = useState('');
  const inspectRequest = (r: RecordEntry) => {
    setSelectedSlot(r.slotId);
    setInspectId(r.id);
    setPage('inspector');
  };
  return {
    page, setPage,
    selectedSlot, setSelectedSlot,
    inspectId, setInspectId,
    inspectRequest,
  };
}
