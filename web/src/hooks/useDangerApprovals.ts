import { useEffect, useMemo, useRef, useState } from 'react';
import { api, type DangerApproval, type PrRef } from '../lib/api.js';

const REFRESH_MS = 5 * 60_000;
const MAX_REFS = 60;

export const dangerKey = (r: PrRef) => `${r.owner}/${r.repo}#${r.number}`.toLowerCase();

/** Danger team-approval state for `refs` (callers pass only PRs whose CI is failing), refetched
 * every 5 minutes and, skipping the server cache, whenever `refreshSignal` changes. */
export function useDangerApprovals(refs: PrRef[], refreshSignal = 0): Record<string, DangerApproval> {
  const [approvals, setApprovals] = useState<Record<string, DangerApproval>>({});
  const refsKey = refs.map(dangerKey).sort().join(',');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const stable = useMemo(() => refs.slice(0, MAX_REFS).map((r) => ({ owner: r.owner, repo: r.repo, number: r.number })), [refsKey]);
  const lastSignal = useRef(refreshSignal);

  useEffect(() => {
    if (stable.length === 0) { setApprovals({}); return; }
    let cancelled = false;
    let fresh = refreshSignal !== lastSignal.current;
    lastSignal.current = refreshSignal;
    const load = () => {
      api.getDangerApprovals(stable, fresh ? { fresh: true } : undefined)
        .then((r) => { if (!cancelled) setApprovals(r.approvals); })
        .catch(() => { /* keep the last known state */ });
      fresh = false;
    };
    load();
    const timer = setInterval(load, REFRESH_MS);
    return () => { cancelled = true; clearInterval(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stable, refreshSignal]);

  return approvals;
}
