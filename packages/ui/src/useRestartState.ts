import { useCallback, useState, type Dispatch, type SetStateAction } from 'react';
import { addRestartReason, type RestartReason } from './feedback';

export function useRestartState(
  setToast: Dispatch<SetStateAction<string>>,
  setFailure: Dispatch<SetStateAction<string>>,
) {
  const [restartReasons, setRestartReasons] = useState<RestartReason[]>([]);
  const [sortingSlots, setSortingSlots] = useState(false);
  const [restartRequested, showRestartPrompt] = useState(false);
  const [restartWarning, setRestartWarning] = useState('');
  const restartPrompt = restartRequested && !(sortingSlots && restartReasons.at(-1) === 'routes');
  const markRestartNeeded = useCallback((reason: RestartReason, warning = '') => {
    setToast('');
    setFailure('');
    setRestartWarning(warning);
    setRestartReasons(prev => addRestartReason(prev, reason));
    showRestartPrompt(true);
  }, [setToast, setFailure]);
  return {
    restartReasons, setRestartReasons,
    sortingSlots, setSortingSlots,
    restartRequested, showRestartPrompt,
    restartWarning, setRestartWarning,
    restartPrompt,
    markRestartNeeded,
  };
}
