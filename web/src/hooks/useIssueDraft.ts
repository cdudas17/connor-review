import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiCallError, type IssueDraft, type PrRef } from '../lib/api.js';

export type PushResult = { ok: true } | { ok: false; conflict: true; githubBody: string } | { ok: false; conflict: false; message: string };

const key = (r: PrRef | null) => (r ? `${r.owner}/${r.repo}#${r.number}`.toLowerCase() : '');

/** The local (unpushed) draft of an issue body, stored by the server outside the repo. */
export function useIssueDraft(issue: PrRef | null) {
  const [draft, setDraft] = useState<IssueDraft | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const currentKey = useRef(key(issue));
  currentKey.current = key(issue);
  const issueKey = key(issue);

  useEffect(() => {
    if (!issue) { setDraft(null); setLoaded(true); return; }
    let cancelled = false;
    setLoaded(false);
    api.getIssueDraft(issue)
      .then(({ draft: d }) => { if (!cancelled) setDraft(d); })
      .catch(() => { if (!cancelled) setDraft(null); })
      .finally(() => { if (!cancelled) setLoaded(true); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [issueKey, reloadKey]);

  const refresh = useCallback(() => setReloadKey((n) => n + 1), []);

  /** Throws ApiCallError (409 DRAFT_CHANGED carries the newer draft in `payload.draft`). */
  const save = useCallback(async (body: string, baseSavedAt: string | null) => {
    if (!issue) return;
    const forKey = key(issue);
    try {
      const { draft: d } = await api.saveIssueDraft(issue, body, baseSavedAt);
      if (currentKey.current === forKey) setDraft(d);
    } catch (e) {
      if (e instanceof ApiCallError && e.code === 'DRAFT_CHANGED' && currentKey.current === forKey) {
        setDraft((e.payload.draft as IssueDraft | null) ?? null);
      }
      throw e;
    }
  }, [issue]);

  const discard = useCallback(async () => {
    if (!issue) return;
    await api.discardIssueDraft(issue);
    if (currentKey.current === key(issue)) setDraft(null);
  }, [issue]);

  const push = useCallback(async (force = false): Promise<PushResult> => {
    if (!issue) return { ok: false, conflict: false, message: 'No issue' };
    try {
      await api.pushIssueDraft(issue, force);
      if (currentKey.current === key(issue)) setDraft(null);
      return { ok: true };
    } catch (e) {
      if (e instanceof ApiCallError && e.code === 'GITHUB_CHANGED') {
        return { ok: false, conflict: true, githubBody: String(e.payload.githubBody ?? '') };
      }
      return { ok: false, conflict: false, message: e instanceof Error ? e.message : String(e) };
    }
  }, [issue]);

  return { draft, loaded, save, discard, push, refresh };
}
