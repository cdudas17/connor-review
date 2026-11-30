import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type WorkersResponse } from '../lib/api.js';

/** Polls `/api/workers` every `intervalMs`; a failed poll keeps the last snapshot. */
export function useWorkers(intervalMs: number) {
  const [data, setData] = useState<WorkersResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);

  const refresh = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      setData(await api.getWorkers());
      setError(null);
    } catch (e) {
      setError((e as Error).message || 'request failed');
    } finally {
      inFlight.current = false;
    }
  }, []);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => { void refresh(); }, intervalMs);
    return () => clearInterval(t);
  }, [refresh, intervalMs]);

  const stop = useCallback(async (id: string) => {
    const { stopped } = await api.stopWorker(id);
    await refresh();
    return stopped;
  }, [refresh]);

  return { data, error, refresh, stop };
}
