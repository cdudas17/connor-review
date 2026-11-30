import type { TrackerNode, TrackerSummary } from './api.js';

// Stale-while-revalidate: the live tracker fetch takes seconds.
const LIST_KEY = 'connor-review.issues2List.v1';
const TREES_KEY = 'connor-review.issues2Trees.v1';
const MAX_TREES = 40;

function read<T>(key: string): T | undefined {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : undefined;
  } catch {
    return undefined;
  }
}

function write(key: string, value: unknown) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* quota — ignore */ }
}

export function getCachedTrackers(owner: string): TrackerSummary[] | undefined {
  const all = read<Record<string, TrackerSummary[]>>(LIST_KEY);
  const list = all?.[owner];
  return Array.isArray(list) ? list : undefined;
}

export function setCachedTrackers(owner: string, trackers: TrackerSummary[]) {
  write(LIST_KEY, { ...read<Record<string, TrackerSummary[]>>(LIST_KEY), [owner]: trackers });
}

type TreeEntry = { tree: TrackerNode; at: number };
const treeKey = (r: { owner: string; repo: string; number: number }) => `${r.owner}/${r.repo}#${r.number}`.toLowerCase();

export function getCachedTree(ref: { owner: string; repo: string; number: number }): TrackerNode | undefined {
  return read<Record<string, TreeEntry>>(TREES_KEY)?.[treeKey(ref)]?.tree;
}

export function setCachedTree(ref: { owner: string; repo: string; number: number }, tree: TrackerNode) {
  const all = { ...read<Record<string, TreeEntry>>(TREES_KEY), [treeKey(ref)]: { tree, at: Date.now() } };
  const kept = Object.entries(all).sort((a, b) => b[1].at - a[1].at).slice(0, MAX_TREES);
  write(TREES_KEY, Object.fromEntries(kept));
}
