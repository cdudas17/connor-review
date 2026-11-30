import { useEffect, useMemo, useRef, useState } from 'react';
import { api, type PrRef, type PrStatus } from '../lib/api.js';

const REFRESH_MS = 60_000;
// Server rejects bigger batches.
const MAX_REFS = 200;

/** PR state + CI for `refs`, keyed `owner/repo#n`; refetched every 60s while mounted, and
 * immediately (skipping the server cache) whenever `refreshSignal` changes. */
export function usePrStatuses(refs: PrRef[], refreshSignal = 0): Record<string, PrStatus> {
  const [statuses, setStatuses] = useState<Record<string, PrStatus>>({});
  const lastSignal = useRef(refreshSignal);
  // Callers pass fresh arrays each render; depend on the content instead.
  const refsKey = refs.map((r) => `${r.owner}/${r.repo}#${r.number}`).join(',');
  const stable = useMemo(() => refs.slice(0, MAX_REFS).map((r) => ({ owner: r.owner, repo: r.repo, number: r.number })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [refsKey]);

  useEffect(() => {
    if (stable.length === 0) { setStatuses({}); return; }
    let cancelled = false;
    let fresh = refreshSignal !== lastSignal.current;
    lastSignal.current = refreshSignal;
    const load = () => {
      const opts = fresh ? { fresh: true } : undefined;
      fresh = false;
      api.getPrStatuses(stable, opts)
        .then((r) => { if (!cancelled) setStatuses(r.statuses); })
        .catch(() => { /* keep the last known statuses; next tick retries */ });
    };
    load();
    const timer = setInterval(load, REFRESH_MS);
    return () => { cancelled = true; clearInterval(timer); };
  }, [stable, refreshSignal]);

  return statuses;
}
