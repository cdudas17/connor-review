interface RollupContextNode {
  __typename?: string;
  // StatusContext fields
  context?: string;
  state?: string;
  targetUrl?: string | null;
  // CheckRun fields
  name?: string;
  status?: string;
  conclusion?: string | null;
  detailsUrl?: string | null;
}

/**
 * Return the URL of the first `buildkite/*` check found in a status-check-rollup
 * contexts array, regardless of whether GitHub serialized it as a StatusContext
 * (typical for the Buildkite GitHub app) or a CheckRun. Returns null when no
 * Buildkite check is present.
 */
export function extractBuildkiteCheckUrl(contexts: RollupContextNode[] | undefined | null): string | null {
  if (!Array.isArray(contexts)) return null;
  for (const c of contexts) {
    if (!c) continue;
    // Match any "buildkite/..." check so this works for any repo/pipeline.
    if (c.context?.startsWith('buildkite/') && c.targetUrl) return c.targetUrl;
    if (c.name?.startsWith('buildkite/') && c.detailsUrl) return c.detailsUrl;
  }
  return null;
}

/**
 * Flatten the heterogeneous rollup contexts array (CheckRun OR StatusContext)
 * into a uniform shape. Used by the "Fix failing CI" flow to give Claude a
 * list of failing checks. `isFailure` is true for any state we'd visually
 * flag as red: FAILURE / ERROR / TIMED_OUT / STARTUP_FAILURE / ACTION_REQUIRED.
 * CANCELLED is deliberately NOT a failure — a cancelled check tells us
 * nothing about pass/fail (typically a workflow that was superseded by
 * a newer push with `cancel-in-progress: true`) and GitHub's rollup
 * doesn't count it against merge, so we don't count it against green
 * either.
 */
export function flattenCiContexts(
  contexts: RollupContextNode[] | undefined | null,
): Array<{ name: string; state: string | null; url: string | null; isFailure: boolean }> {
  if (!Array.isArray(contexts)) return [];
  return contexts.map((c) => {
    const isCheckRun = c?.__typename === 'CheckRun';
    if (isCheckRun) {
      // For check runs, "conclusion" is the terminal state; "status" tells
      // us whether the check is still in progress. We surface conclusion when
      // the check is done, status otherwise.
      const concluded = c.status === 'COMPLETED';
      const state = concluded ? (c.conclusion ?? null) : (c.status ?? null);
      return {
        name: c.name ?? '',
        state,
        url: c.detailsUrl ?? null,
        isFailure: concluded && (
          state === 'FAILURE' ||
          state === 'ACTION_REQUIRED' ||
          state === 'TIMED_OUT' ||
          state === 'STARTUP_FAILURE'
        ),
      };
    }
    return {
      name: c?.context ?? '',
      state: c?.state ?? null,
      url: c?.targetUrl ?? null,
      isFailure: c?.state === 'FAILURE' || c?.state === 'ERROR',
    };
  }).filter((x) => x.name);
}

/**
 * Reconcile GitHub's `statusCheckRollup.state` with the per-context view
 * of the same rollup. GitHub occasionally reports the rollup as FAILURE
 * or ERROR while every visible context on the current head is passing
 * — usually a stale required-check bound to an older head SHA, or a
 * cancelled required check that no longer appears in contexts. In
 * that scenario the PR is mergeable and looks green in GitHub's Files
 * → Checks list, but our row badge would render red because it trusts
 * the rollup state directly. Downgrade FAILURE/ERROR to what the
 * contexts actually say when nothing is really failing.
 *
 * Only fires when rollupState is FAILURE or ERROR. All other states
 * (SUCCESS / PENDING / EXPECTED / null) pass through unchanged.
 */
export function reconcileCiStatus(
  rollupState: string | null | undefined,
  contexts: RollupContextNode[] | undefined | null,
): 'SUCCESS' | 'FAILURE' | 'PENDING' | 'ERROR' | 'EXPECTED' | null {
  const state = (rollupState ?? null) as
    | 'SUCCESS' | 'FAILURE' | 'PENDING' | 'ERROR' | 'EXPECTED' | null;
  if (state !== 'FAILURE' && state !== 'ERROR') return state;

  const flattened = flattenCiContexts(contexts);
  if (flattened.length === 0) return state;
  if (flattened.some((c) => c.isFailure)) return state;

  // Every visible context is non-failure. If they've all reached a
  // terminal non-failure state → treat as SUCCESS. If some are still
  // running/queued → PENDING.
  const { passed, total } = countCiContexts(contexts);
  return passed === total ? 'SUCCESS' : 'PENDING';
}

/** Counts of passing vs total CI contexts on the rollup. Matches GitHub's
 * "9 of 10 successful" surface — passed includes SUCCESS / NEUTRAL / SKIPPED
 * (a "successful" terminal state from the user's POV); total counts every
 * context regardless of state so still-running pipelines also raise the
 * denominator. */
export function countCiContexts(
  contexts: RollupContextNode[] | undefined | null,
): { passed: number; total: number } {
  if (!Array.isArray(contexts)) return { passed: 0, total: 0 };
  let passed = 0;
  let total = 0;
  for (const c of contexts) {
    if (!c) continue;
    if (c.__typename === 'CheckRun') {
      total++;
      // Treat pending/in-progress as "not yet passed". Once COMPLETED we look
      // at conclusion — SUCCESS / NEUTRAL / SKIPPED / CANCELLED count as
      // passing (CANCELLED is treated like SKIPPED throughout the app: no
      // signal about the underlying work, don't hold up the "N of M passing"
      // ratio).
      if (c.status === 'COMPLETED' && (
        c.conclusion === 'SUCCESS' ||
        c.conclusion === 'NEUTRAL' ||
        c.conclusion === 'SKIPPED' ||
        c.conclusion === 'CANCELLED'
      )) {
        passed++;
      }
    } else if (c.__typename === 'StatusContext') {
      total++;
      if (c.state === 'SUCCESS') passed++;
    }
  }
  return { passed, total };
}

/**
 * Detect whether this PR has an active Trunk merge-queue check run. Trunk's
 * GitHub app posts a check whose name starts with "Trunk" (typically
 * "Trunk Merge") and stays in QUEUED / IN_PROGRESS while the PR is parked in
 * Trunk's merge queue. Falls back to the legacy StatusContext shape just in
 * case Trunk's integration ever uses that surface.
 *
 * Returns false for repos that don't use Trunk (no such check exists), so
 * callers can call this unconditionally regardless of repo.
 */
export function detectTrunkInQueue(contexts: RollupContextNode[] | undefined | null): boolean {
  if (!Array.isArray(contexts)) return false;
  for (const c of contexts) {
    if (!c) continue;
    if (c.__typename === 'CheckRun') {
      const name = c.name ?? '';
      if (!/^trunk/i.test(name)) continue;
      if (c.status === 'QUEUED' || c.status === 'IN_PROGRESS') return true;
    } else if (c.__typename === 'StatusContext') {
      const name = c.context ?? '';
      if (!/^trunk/i.test(name)) continue;
      if (c.state === 'PENDING') return true;
    }
  }
  return false;
}
