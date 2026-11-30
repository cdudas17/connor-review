import { useEffect, useState } from 'react';
import { api, type WorkerDetail, type WorkerEvent } from '../lib/api.js';

const POLL_MS = 1000;

function merge(prev: WorkerEvent[], next: WorkerEvent[], firstSeq: number): WorkerEvent[] {
  if (next.length === 0) return prev.filter((e) => e.seq >= firstSeq);
  const from = next[0].seq;
  return [...prev.filter((e) => e.seq >= firstSeq && e.seq < from), ...next];
}

export function useWorkerDetail(id: string | null) {
  const [detail, setDetail] = useState<WorkerDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setDetail(null);
    setError(null);
    if (!id) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let events: WorkerEvent[] = [];
    const poll = async () => {
      try {
        const after = events.length ? events[events.length - 1].seq : 0;
        const d = await api.getWorker(id, after);
        if (cancelled) return;
        events = merge(events, d.events, d.firstSeq);
        setDetail((prev) => ({ ...d, events, earlierTurns: after === 0 ? d.earlierTurns : prev?.earlierTurns }));
        setError(null);
        if (d.worker.status === 'running') timer = setTimeout(() => { void poll(); }, POLL_MS);
      } catch (e) {
        if (cancelled) return;
        setError((e as Error).message || 'request failed');
        timer = setTimeout(() => { void poll(); }, POLL_MS * 3);
      }
    };
    void poll();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [id]);

  return { detail, error };
}
