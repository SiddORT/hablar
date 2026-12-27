import { useCallback, useEffect, useRef, useState, type DependencyList } from 'react';
import { statusOf } from './admin-errors';

/** Loads admin data again whenever the inputs change, keeping the last rows meanwhile. */
export function useLoad<T>(load: (signal: AbortSignal) => Promise<T>, inputs: DependencyList, onAuthLost: (message: string) => void) {
  const [state, setState] = useState<{ data: T | null; loading: boolean; failed: boolean }>({ data: null, loading: true, failed: false });
  const [tick, setTick] = useState(0);
  const lost = useRef(onAuthLost);
  lost.current = onAuthLost;

  useEffect(() => {
    const ctrl = new AbortController();
    setState((current) => ({ data: current.data, loading: true, failed: false }));
    load(ctrl.signal)
      .then((data) => { if (!ctrl.signal.aborted) setState({ data, loading: false, failed: false }); })
      .catch((error) => {
        if (ctrl.signal.aborted) return;
        if (statusOf(error) === 401 || statusOf(error) === 403) { lost.current('You were signed out. Please sign in again.'); return; }
        setState({ data: null, loading: false, failed: true });
      });
    return () => ctrl.abort();
  }, [...inputs, tick]);

  return { ...state, refresh: useCallback(() => setTick((value) => value + 1), []) };
}
