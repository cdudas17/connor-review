import { useCallback, useEffect, useMemo, useState } from 'react';
import { isAutoViewed } from '../lib/autoViewed.js';

const STORAGE_KEY = 'connor-review.viewedPaths.v1';
/** Auto-viewed paths the user unchecked, so they stay expanded. */
const UNVIEWED_KEY = 'connor-review.unviewedPaths.v1';

interface Identity { owner: string; repo: string; number: number; }
function prKey(id: Identity) { return `${id.owner}/${id.repo}#${id.number}`; }

export interface ViewedPaths { has(path: string): boolean }

type ByPr = Record<string, string[]>;

function load(key: string): ByPr {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { return {}; }
}

function toggle(cur: ByPr, k: string, path: string, on: boolean): ByPr {
  const set = new Set(cur[k] ?? []);
  if (on === set.has(path)) return cur;
  if (on) set.add(path); else set.delete(path);
  return { ...cur, [k]: Array.from(set) };
}

/**
 * Tracks the set of "Viewed" file paths per PR. Persists to localStorage so
 * a closed-and-reopened drawer remembers which files you'd already checked off.
 * Paths matching `autoViewedPaths` count as viewed until unchecked.
 */
export function useViewedPaths() {
  const [viewed, setViewedState] = useState<ByPr>(() => load(STORAGE_KEY));
  const [unviewed, setUnviewed] = useState<ByPr>(() => load(UNVIEWED_KEY));

  useEffect(() => { localStorage.setItem(STORAGE_KEY, JSON.stringify(viewed)); }, [viewed]);
  useEffect(() => { localStorage.setItem(UNVIEWED_KEY, JSON.stringify(unviewed)); }, [unviewed]);

  const getViewedFor = useCallback((id: Identity | null): ViewedPaths => {
    if (!id) return { has: () => false };
    const k = prKey(id);
    const on = new Set(viewed[k] ?? []);
    const off = new Set(unviewed[k] ?? []);
    return { has: (path) => on.has(path) || (isAutoViewed(path) && !off.has(path)) };
  }, [viewed, unviewed]);

  const setViewed = useCallback((id: Identity, path: string, isViewed: boolean) => {
    const k = prKey(id);
    setViewedState((cur) => toggle(cur, k, path, isViewed));
    if (isAutoViewed(path)) setUnviewed((cur) => toggle(cur, k, path, !isViewed));
  }, []);

  return useMemo(() => ({ getViewedFor, setViewed }), [getViewedFor, setViewed]);
}
