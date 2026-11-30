import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDownIcon, ChevronRightIcon, XIcon } from '@primer/octicons-react';
import { api, type PrRef, type TrackerNode } from '../lib/api.js';
import { APP_CONFIG } from '../config.js';
import { useTrackers } from '../hooks/useTrackers.js';
import { prefetchIssue } from '../hooks/useIssueDetails.js';
import { getCachedTree, setCachedTree } from '../lib/trackerCache.js';
import { IssueTree, nodeKey } from './IssueTree.js';

/** Accepts `https://github.com/o/r/issues/N` or `o/r#N`. */
export function parseIssueRef(input: string): PrRef | null {
  const s = input.trim();
  const m = s.match(/^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/issues\/(\d+)/i)
    ?? s.match(/^([\w.-]+)\/([\w.-]+)#(\d+)$/);
  return m ? { owner: m[1], repo: m[2], number: Number(m[3]) } : null;
}

interface Props {
  /** `selected` is the node clicked inside an expanded tree; row clicks pass only `root`. */
  onOpen: (root: PrRef, selected?: PrRef) => void;
  /** Bumped by the header's Refresh button: refetch the list and every loaded tree. */
  refreshSignal?: number;
}

type TreeState = { tree?: TrackerNode; loading?: boolean; error?: string };

export function Issues2Tab({ onOpen, refreshSignal = 0 }: Props) {
  const { trackers, pinned, pin, unpin, loading, error, refresh } = useTrackers(APP_CONFIG.myIssuesOwner || undefined);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [trees, setTrees] = useState<Record<string, TreeState>>({});
  const requested = useRef<Set<string>>(new Set());
  const [input, setInput] = useState('');
  const [inputError, setInputError] = useState<string | null>(null);

  const rows = useMemo(() => {
    const seen = new Set(trackers.map((t) => nodeKey(t).toLowerCase()));
    const pinnedOnly = pinned.filter((p) => !seen.has(nodeKey(p).toLowerCase()));
    return [
      ...trackers.map((t) => ({ ref: { owner: t.owner, repo: t.repo, number: t.number } as PrRef, summary: t, pinned: false })),
      ...pinnedOnly.map((p) => ({ ref: p, summary: null, pinned: true })),
    ];
  }, [trackers, pinned]);

  const loadTree = useCallback((ref: PrRef) => {
    const key = nodeKey(ref);
    if (requested.current.has(key)) return;
    requested.current.add(key);
    const cached = getCachedTree(ref);
    setTrees((t) => ({ ...t, [key]: { tree: t[key]?.tree ?? cached, loading: true } }));
    api.getTrackerTree(ref.owner, ref.repo, ref.number)
      .then((tree) => {
        setCachedTree(ref, tree);
        setTrees((t) => ({ ...t, [key]: { tree } }));
      })
      .catch((e) => {
        // Forget the request so collapsing and re-expanding retries.
        requested.current.delete(key);
        setTrees((t) => ({ ...t, [key]: { tree: t[key]?.tree, error: (e as Error).message } }));
      });
  }, []);

  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const pinnedRef = useRef(pinned);
  pinnedRef.current = pinned;
  const lastSignal = useRef(refreshSignal);
  useEffect(() => {
    if (refreshSignal === lastSignal.current) return;
    lastSignal.current = refreshSignal;
    refresh();
    requested.current.clear();
    const reload = new Map<string, PrRef>();
    for (const p of pinnedRef.current) reload.set(nodeKey(p), p);
    for (const key of expandedRef.current) {
      const m = key.match(/^([^/]+)\/([^#]+)#(\d+)$/);
      if (m) reload.set(key, { owner: m[1], repo: m[2], number: Number(m[3]) });
    }
    for (const ref of reload.values()) loadTree(ref);
  }, [refreshSignal, refresh, loadTree]);

  // Warm each root issue so opening the workspace doesn't wait on its body.
  useEffect(() => { for (const r of rows) void prefetchIssue(r.ref); }, [rows]);

  // Pins carry no title, so load their trees up front.
  useEffect(() => { for (const p of pinned) loadTree(p); }, [pinned, loadTree]);

  const toggle = (ref: PrRef) => {
    const key = nodeKey(ref);
    setExpanded((cur) => {
      const next = new Set(cur);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
    loadTree(ref);
  };

  const submit = () => {
    const ref = parseIssueRef(input);
    if (!ref) {
      setInputError('Enter https://github.com/owner/repo/issues/N or owner/repo#N');
      return;
    }
    setInputError(null);
    pin(ref);
    setInput('');
  };

  return (
    <section className="issues2-tab">
      <div className="issues2-add">
        <input
          type="text"
          className="issues2-add-input"
          placeholder="Add issue URL (github.com/o/r/issues/N or o/r#N)"
          value={input}
          onChange={(e) => { setInput(e.target.value); setInputError(null); }}
          onKeyDown={(e) => { if (e.key === 'Enter') submit(); }}
        />
        <button type="button" className="issues2-add-btn" onClick={submit}>Pin</button>
      </div>
      {inputError && <p className="issues2-error">{inputError}</p>}
      {loading && rows.length === 0 && (
        <p className="empty"><span className="loading-spinner" aria-hidden="true" /> Loading trackers…</p>
      )}
      {error && <p className="issues2-error">{error.message || 'Failed to load trackers'}</p>}
      {!loading && !error && rows.length === 0 && <p className="empty">No tracker issues found.</p>}
      <ul className="issues2-list">
        {rows.map(({ ref, summary, pinned: isPinned }) => {
          const key = nodeKey(ref);
          const st = trees[key];
          const title = summary?.title ?? st?.tree?.title ?? key;
          const completed = summary?.completed ?? st?.tree?.completed;
          const total = summary?.total ?? st?.tree?.total;
          const pct = total ? Math.round(((completed ?? 0) / total) * 100) : 0;
          const open = expanded.has(key);
          return (
            <li key={key} className="issues2-row-wrap">
              <div className="issues2-row">
                <button
                  type="button"
                  className="issues2-toggle"
                  aria-label={`${open ? 'Collapse' : 'Expand'} ${title}`}
                  aria-expanded={open}
                  onClick={() => toggle(ref)}
                >
                  {open ? <ChevronDownIcon size={16} /> : <ChevronRightIcon size={16} />}
                </button>
                <div
                  className="issues2-main"
                  role="button"
                  tabIndex={0}
                  onClick={() => onOpen(ref)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(ref); }
                  }}
                >
                  <span className="issues2-title">{title}</span>
                  <span className="issues2-repo">{key}</span>
                  {total != null && (
                    <>
                      <span className="issues2-progress" aria-hidden="true">
                        <span className="issues2-progress-fill" style={{ width: `${pct}%` }} />
                      </span>
                      <span className="issues2-count">{completed} of {total}</span>
                    </>
                  )}
                </div>
                {isPinned && (
                  <button type="button" className="issues2-unpin" aria-label={`Unpin ${key}`} onClick={() => unpin(ref)}>
                    <XIcon size={14} />
                  </button>
                )}
              </div>
              {open && (
                <div className="issues2-tree">
                  {st?.loading && <span className="loading-spinner" aria-label="Loading tree" />}
                  {st?.error && <p className="issues2-error">{st.error}</p>}
                  {st?.tree && (
                    <IssueTree root={st.tree} selected={null} onSelect={(n) => onOpen(ref, { owner: n.owner, repo: n.repo, number: n.number })} />
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
