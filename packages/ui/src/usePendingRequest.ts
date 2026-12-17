import { useEffect, useRef } from 'react';

// A request stays consumed across parent renders and Strict Mode effect replays.
// Reset to null between identical commands. A different request can run immediately.
export function usePendingRequest<T>(request: T | null, handle: (request: T) => void) {
  const consumed = useRef<T | null>(null);
  useEffect(() => {
    if (Object.is(consumed.current, request)) return;
    consumed.current = request;
    if (request !== null) handle(request);
  }, [request, handle]);
}
