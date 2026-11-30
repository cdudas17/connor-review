import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type ApiCallError, type PrRef, type TrackerSummary } from '../lib/api.js';
import { getCachedTrackers, setCachedTrackers } from '../lib/trackerCache.js';

const PINS_KEY = 'connor-review.issues2Pins.v1';

const sameRef = (a: PrRef, b: PrRef) =>
  a.owner.toLowerCase() === b.owner.toLowerCase()
  && a.repo.toLowerCase() === b.repo.toLowerCase()
  && a.number === b.number;

function loadPins(): PrRef[] {
  try {
    const raw = JSON.parse(localStorage.getItem(PINS_KEY) ?? '[]');
    if (!Array.isArray(raw)) return [];
    return raw.filter((r): r is PrRef =>
      !!r && typeof r.owner === 'string' && typeof r.repo === 'string' && Number.isInteger(r.number))
      .map((r) => ({ owner: r.owner, repo: r.repo, number: r.number }));
  } catch {
    return [];
  }
}

function savePins(pins: PrRef[]) {
  try { localStorage.setItem(PINS_KEY, JSON.stringify(pins)); } catch { /* quota — ignore */ }
}

/** Tracker issues for `owner` plus the locally pinned set of tracker refs. */
export function useTrackers(owner?: string) {
  const [trackers, setTrackers] = useState<TrackerSummary[]>(() => getCachedTrackers(owner ?? '') ?? []);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ApiCallError | null>(null);
  const [pinned, setPinned] = useState<PrRef[]>(loadPins);
  const [reloadKey, setReloadKey] = useState(0);
  const freshNext = useRef(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    const fresh = freshNext.current;
    freshNext.current = false;
    api.getTrackers(owner, { fresh })
      .then((r) => {
        setCachedTrackers(owner ?? '', r.trackers);
        if (!cancelled) setTrackers(r.trackers);
      })
      .catch((e) => { if (!cancelled) setError(e as ApiCallError); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [owner, reloadKey]);

  const pin = useCallback((ref: PrRef) => {
    setPinned((cur) => {
      if (cur.some((p) => sameRef(p, ref))) return cur;
      const next = [...cur, { owner: ref.owner, repo: ref.repo, number: ref.number }];
      savePins(next);
      return next;
    });
  }, []);

  const unpin = useCallback((ref: PrRef) => {
    setPinned((cur) => {
      const next = cur.filter((p) => !sameRef(p, ref));
      if (next.length === cur.length) return cur;
      savePins(next);
      return next;
    });
  }, []);

  /** Refetches, bypassing the server cache. */
  const refresh = useCallback(() => {
    freshNext.current = true;
    setReloadKey((k) => k + 1);
  }, []);

  return { trackers, pinned, pin, unpin, loading, error, refresh };
}
