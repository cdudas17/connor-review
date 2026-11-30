import { useEffect, useMemo, useState } from 'react';
import { api, ApiCallError } from '../lib/api.js';
import { RspecFailureList } from './RspecFailureList.js';
import { BuildJobChips } from './BuildJobChips.js';

function CloseIcon({ size = 16 }: { size?: number }) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" focusable="false">
      <path fill="currentColor" d="M3.72 3.72a.75.75 0 0 1 1.06 0L8 6.94l3.22-3.22a.75.75 0 1 1 1.06 1.06L9.06 8l3.22 3.22a.75.75 0 1 1-1.06 1.06L8 9.06l-3.22 3.22a.75.75 0 0 1-1.06-1.06L6.94 8 3.72 4.78a.75.75 0 0 1 0-1.06z"/>
    </svg>
  );
}

interface CiContext {
  name: string;
  state: string | null;
  url: string | null;
  isFailure: boolean;
}

type Bucket = 'failure' | 'pending' | 'skipped' | 'success';
function bucketOf(c: CiContext): Bucket {
  if (c.isFailure) return 'failure';
  const s = (c.state ?? '').toUpperCase();
  // CANCELLED lands in `skipped`, not `pending` — matches how GitHub's
  // rollup treats a superseded check: no signal, don't hold up the row.
  if (s === 'SKIPPED' || s === 'NEUTRAL' || s === 'CANCELLED') return 'skipped';
  if (s === 'SUCCESS') return 'success';
  return 'pending'; // QUEUED / IN_PROGRESS / PENDING / unknown
}
function iconFor(b: Bucket): string {
  return b === 'failure' ? '✗' : b === 'success' ? '✓' : b === 'skipped' ? '–' : '●';
}
function labelFor(b: Bucket): string {
  return b === 'failure' ? 'Failing' : b === 'success' ? 'Successful' : b === 'skipped' ? 'Skipped' : 'Pending';
}

/** Does this check come from Buildkite? Buildkite contexts always link to a
 * buildkite.com URL. The "Failures" view applies the Buildkite-style red-X
 * row treatment only to these — non-Buildkite failures (CircleCI, GitHub
 * Actions, etc.) keep the standard row layout. */
function isBuildkite(c: CiContext): boolean {
  if (!c.url) return false;
  try { return new URL(c.url).hostname.endsWith('buildkite.com'); }
  catch { return false; }
}

interface Props {
  /** PR identity for the checks panel — null hides the drawer. */
  target: { owner: string; repo: string; number: number } | null;
  /** Optional pre-supplied contexts (e.g. from an already-open drawer's meta).
   * When provided we skip the fetch on open and render immediately; the
   * drawer still re-fetches once mounted to pick up any drift. */
  contexts?: CiContext[];
  onClose: () => void;
  /** When provided AND there are failing checks, the header gains a "Fix CI"
   * button that fires the same Claude-driven fix flow as the drawer footer.
   * Pass `undefined` for local-branch PRs or any case where the action
   * shouldn't be offered. */
  onFixCi?: () => void;
  /** Set to true to render the button in its disabled / running state
   * (used while a fix-CI run is already in flight for this PR). */
  ciFixRunning?: boolean;
  /** Fire the rebase-onto-base flow. Rendered whenever provided —
   *  handy to grab preemptively without waiting for Fix CI to detect
   *  the failure is base drift. */
  onRebase?: () => void;
  /** When true, the Rebase button shows its loading state. */
  rebaseRunning?: boolean;
  /** Hand the failure text to the PR drawer's chat. App opens the PR drawer
   *  with it attached as CI context; passed as a prop so the drilldown
   *  component doesn't need to know about the chat plumbing. */
  onAskAI?: (prompt: string) => void;
}

/** Click-target for the CI badge. Opens a right-side drawer listing every
 * CI check on the PR's head commit, grouped failing → pending → skipped →
 * passing. Each row shows the check's state icon, name, and a Details
 * link when one's available. Mirrors GitHub's "Some checks were not
 * successful" panel. */
interface BkDetail {
  buildWebUrl: string;
  focusedJob: { id: string; name?: string; web_url?: string; state?: string; exit_status?: number | null } | null;
  failedJobs: Array<{ id: string; name?: string; web_url?: string; state?: string; exit_status?: number | null }>;
  allJobs: Array<{
    id: string;
    name?: string;
    step_key?: string;
    state?: string;
    exit_status: number | null;
    web_url?: string;
    parallel_group_index: number | null;
    parallel_group_total: number | null;
  }>;
  annotations: Array<{ id: string; context: string; style: 'success' | 'info' | 'warning' | 'error'; body_html: string }>;
}

type BkState =
  | { kind: 'closed' }
  | { kind: 'loading' }
  | { kind: 'ok'; detail: BkDetail }
  | { kind: 'error'; code: string; message: string };

export function CiChecksDrawer({ target, contexts: seedContexts, onClose, onFixCi, ciFixRunning, onRebase, rebaseRunning, onAskAI }: Props) {
  const [contexts, setContexts] = useState<CiContext[] | null>(seedContexts ?? null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Per-row Buildkite expand state, keyed by check URL. We don't load anything
  // until the user clicks a row, then we cache the result here.
  const [bkExpanded, setBkExpanded] = useState<Record<string, BkState>>({});

  useEffect(() => {
    if (!target) { setContexts(seedContexts ?? null); setError(null); return; }
    // If we have seed contexts, show them immediately but still fetch fresh
    // in the background — a click that opens the drawer expects current data.
    if (seedContexts) setContexts(seedContexts);
    let cancelled = false;
    setLoading(true);
    setError(null);
    api.getPullRequest(target.owner, target.repo, target.number, { fresh: true })
      .then((m) => { if (!cancelled) setContexts(m.ciContexts ?? []); })
      .catch((e) => { if (!cancelled) setError((e as ApiCallError).message); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
    // seedContexts intentionally excluded — we only want refetches on target change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target?.owner, target?.repo, target?.number]);

  useEffect(() => {
    if (!target) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [target, onClose]);

  const grouped = useMemo(() => {
    if (!contexts) return null;
    const out: Record<Bucket, CiContext[]> = { failure: [], pending: [], skipped: [], success: [] };
    for (const c of contexts) out[bucketOf(c)].push(c);
    // Stable name sort within each bucket.
    for (const k of Object.keys(out) as Bucket[]) out[k].sort((a, b) => a.name.localeCompare(b.name));
    return out;
  }, [contexts]);

  // Reset per-row Buildkite expansions whenever the drawer target changes —
  // the next drawer open shouldn't show drill-ins from the previous PR.
  useEffect(() => { setBkExpanded({}); }, [target?.owner, target?.repo, target?.number]);

  const fetchBuildkiteRow = (url: string) => {
    api.getBuildkiteFailures(url)
      .then((detail) => setBkExpanded((c) => ({ ...c, [url]: { kind: 'ok', detail } })))
      .catch((e) => setBkExpanded((c) => ({ ...c, [url]: { kind: 'error', code: (e as ApiCallError).code ?? 'UNKNOWN', message: (e as Error).message } })));
  };

  const toggleBuildkiteRow = (url: string) => {
    setBkExpanded((cur) => {
      const existing = cur[url];
      // Clicking again on an expanded row collapses; clicking on closed or
      // errored row triggers a fresh fetch.
      if (existing && (existing.kind === 'ok' || existing.kind === 'loading')) {
        const next = { ...cur };
        delete next[url];
        return next;
      }
      // Fire the fetch outside of setState (no await — let it land async).
      fetchBuildkiteRow(url);
      return { ...cur, [url]: { kind: 'loading' as const } };
    });
  };

  // Auto-open every failing Buildkite check as soon as the contexts land.
  // The user's workflow was always to expand red rows one-by-one — do it
  // for them. Skips rows that are already loading/ok/errored (in the
  // bkExpanded map) so a manual collapse doesn't get re-opened by a
  // subsequent context refresh.
  useEffect(() => {
    if (!contexts) return;
    const targets = contexts.filter((c) => c.isFailure && isBuildkite(c) && c.url && !(c.url in bkExpanded));
    if (targets.length === 0) return;
    // Set all to loading in one batch, then fire fetches in parallel.
    setBkExpanded((cur) => {
      const next = { ...cur };
      for (const c of targets) next[c.url!] = { kind: 'loading' as const };
      return next;
    });
    for (const c of targets) fetchBuildkiteRow(c.url!);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- bkExpanded is used only to skip already-tracked rows; depending on it would loop.
  }, [contexts]);

  if (!target) return null;
  return (
    <>
      <div className="drawer-backdrop ci-checks-backdrop" onClick={onClose} aria-hidden="true" />
      <aside className="drawer ci-checks-drawer" aria-label={`CI checks for ${target.owner}/${target.repo}#${target.number}`}>
        <header className="ci-checks-header">
          <div className="ci-checks-header-row">
            <h2>CI checks</h2>
            <div className="ci-checks-header-actions">
              {onFixCi && grouped && grouped.failure.length > 0 && (
                <button
                  type="button"
                  className="btn-fix-ci ci-checks-fix-ci"
                  disabled={!!ciFixRunning}
                  onClick={onFixCi}
                  title={`Spin up a worktree, install deps, and ask Claude to fix the ${grouped.failure.length} failing check${grouped.failure.length === 1 ? '' : 's'}`}
                >
                  {ciFixRunning ? 'Fixing CI…' : `Fix CI (${grouped.failure.length})`}
                </button>
              )}
              {onRebase && (
                <button
                  type="button"
                  className="btn-rebase ci-checks-rebase"
                  disabled={!!rebaseRunning}
                  onClick={onRebase}
                  title="Rebase this PR onto its base branch. Runs in a throwaway worktree; Claude resolves any conflict markers under the same strict guidance the merge-conflict flow uses. Force-pushes with lease when done."
                >
                  {rebaseRunning ? 'Rebasing…' : 'Rebase'}
                </button>
              )}
              <button
                type="button"
                className="drawer-close ci-checks-header-close has-tooltip"
                data-tooltip="Close (Esc)"
                aria-label="Close"
                onClick={onClose}
              >
                <CloseIcon size={18} />
              </button>
            </div>
          </div>
          <p className="ci-checks-summary">
            {grouped
              ? <>
                  {grouped.failure.length > 0 && <span className="ci-checks-summary-failure">{grouped.failure.length} failing</span>}
                  {grouped.failure.length > 0 && (grouped.pending.length + grouped.skipped.length + grouped.success.length > 0) && ', '}
                  {grouped.pending.length > 0 && <>{grouped.pending.length} pending{(grouped.skipped.length + grouped.success.length > 0) && ', '}</>}
                  {grouped.skipped.length > 0 && <>{grouped.skipped.length} skipped{grouped.success.length > 0 && ', '}</>}
                  {grouped.success.length > 0 && <span className="ci-checks-summary-success">{grouped.success.length} passing</span>}
                  {grouped.failure.length + grouped.pending.length + grouped.skipped.length + grouped.success.length === 0 && 'No checks reported for this commit.'}
                </>
              : loading
                ? <><span className="loading-spinner" aria-hidden="true" /> Loading…</>
                : error
                  ? <span className="ci-checks-summary-failure">{error}</span>
                  : null}
          </p>
          <p className="ci-checks-target">{target.owner}/{target.repo}#{target.number}</p>
        </header>
        {grouped && (
          <ul className="ci-checks-list">
            {(['failure', 'pending', 'skipped', 'success'] as const).flatMap((bucket) =>
              grouped[bucket].map((c) => {
                const bkStyled = bucket === 'failure' && isBuildkite(c);
                const bk = bkStyled && c.url ? bkExpanded[c.url] : undefined;
                const isOpen = bk && (bk.kind === 'loading' || bk.kind === 'ok' || bk.kind === 'error');
                return (
                  <li key={`${bucket}:${c.name}`} className={`ci-checks-item ci-checks-${bucket}${bkStyled ? ' ci-checks-buildkite-failure' : ''}${isOpen ? ' ci-checks-buildkite-open' : ''}`}>
                    <span className="ci-checks-state-icon" aria-hidden="true">{iconFor(bucket)}</span>
                    <span className="ci-checks-item-body">
                      <span className="ci-checks-item-name-row">
                        {bkStyled && c.url && (
                          <button
                            type="button"
                            className={`ci-checks-buildkite-chevron${isOpen ? ' ci-checks-buildkite-chevron-open' : ''}`}
                            onClick={(e) => { e.preventDefault(); toggleBuildkiteRow(c.url!); }}
                            aria-expanded={isOpen ? 'true' : 'false'}
                            aria-label={isOpen ? 'Hide test failure details' : 'Show test failure details'}
                          >▸</button>
                        )}
                        <span className="ci-checks-item-name">{c.name}</span>
                        {bkStyled && c.url && (
                          <a className="ci-checks-item-details ci-checks-item-details-inline" href={c.url} target="_blank" rel="noopener noreferrer">Details</a>
                        )}
                      </span>
                      <span className="ci-checks-item-status">{labelFor(bucket)}{c.state ? ` · ${c.state.toLowerCase()}` : ''}</span>
                      {isOpen && (
                        <div className="ci-checks-buildkite-detail">
                          {bk!.kind === 'loading' && (
                            <p className="ci-checks-buildkite-loading"><span className="loading-spinner" aria-hidden="true" /> Loading failure details from Buildkite…</p>
                          )}
                          {bk!.kind === 'error' && (
                            <div className="ci-checks-buildkite-error">
                              <strong>Couldn't load Buildkite failures.</strong>
                              <p>{bk!.message}</p>
                              {bk!.code === 'NO_TOKEN' && (
                                <p className="ci-checks-buildkite-hint">Export <code>BUILDKITE_API_TOKEN</code> in your shell and restart the server.</p>
                              )}
                            </div>
                          )}
                          {bk!.kind === 'ok' && (() => {
                            // Highlight the chip that matches the check the
                            // user clicked into — either by focused-job UUID
                            // (fragment on the URL) or by name match.
                            const activeStepKey = bk!.detail.allJobs.find((j) => j.id === bk!.detail.focusedJob?.id)?.step_key
                              ?? bk!.detail.allJobs.find((j) => j.name === c.name)?.step_key
                              ?? undefined;
                            return (
                              <>
                                {bk!.detail.allJobs.length > 0 && (
                                  <BuildJobChips jobs={bk!.detail.allJobs} activeStepKey={activeStepKey} />
                                )}
                                <RspecFailureList
                                  jobName={c.name}
                                  jobWebUrl={c.url ?? undefined}
                                  buildWebUrl={bk!.detail.buildWebUrl}
                                  annotations={bk!.detail.annotations}
                                  onAskAI={onAskAI}
                                />
                              </>
                            );
                          })()}
                        </div>
                      )}
                    </span>
                    {c.url && !bkStyled && (
                      <a className="ci-checks-item-details" href={c.url} target="_blank" rel="noopener noreferrer">Details</a>
                    )}
                  </li>
                );
              }),
            )}
          </ul>
        )}
      </aside>
    </>
  );
}
