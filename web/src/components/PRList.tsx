import { useState } from 'react';
import type { TrackedPR } from '../types.js';
import { StatusBadge } from './StatusBadge.js';
import { GhStatusBadge } from './GhStatusBadge.js';
import { CiBadge } from './CiBadge.js';
import { AIBadge } from './AIBadge.js';
import type { ChatBadge } from '../hooks/usePRChat.js';
import { ConflictBadge } from './ConflictBadge.js';
import { RebaseBadge } from './RebaseBadge.js';
import { LabelChips } from './LabelChips.js';
import type { FilterMode } from './FilterToggle.js';
import { GitMergeIcon, GitMergeQueueIcon, CopyIcon, CheckIcon, EyeIcon } from '@primer/octicons-react';
import { WorkflowButton } from './WorkflowButton.js';
import { DangerReviewsChip, DangerTeamChip } from './DangerTeamChip.js';
import { dangerKey, useDangerApprovals } from '../hooks/useDangerApprovals.js';
import type { PrWorkflow, WorkflowRun } from '../lib/workflowTypes.js';
import { workflowMatches } from '../lib/runWorkflow.js';

interface Identity {
  owner: string;
  repo: string;
  number: number;
  source?: 'github' | 'local';
  branch?: string;
  localPath?: string;
}
function prKey(id: Identity) { return `${id.owner}/${id.repo}#${id.number}`; }

function formatOpenedAt(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const y = d.getFullYear();
  return `${m}/${day}/${y}`;
}

interface Props {
  prs: TrackedPR[];
  mode: FilterMode;
  onOpen: (id: Identity) => void;
  /** When set, a checkbox is rendered on each row; clicks on the checkbox don't open the drawer. */
  selection?: {
    selectedKeys: Set<string>;
    onToggle: (id: Identity) => void;
    /** Optional predicate — when false for a row, no checkbox renders on that row. */
    isSelectable?: (id: Identity) => boolean;
  };
  /** Reads `usePRChat`'s `badgeFor`. When provided, each row renders a small
   * badge for the PR's chat state: loading / error / unread / success. */
  aiStateFor?: (id: { owner: string; repo: string; number: number }) => ChatBadge;
  /** Per-PR conflict-resolution state. When provided AND the PR has
   * `hasConflicts`, the ConflictBadge becomes a button driven by
   * `onResolveConflicts`. Distinct from `aiStateFor` to keep the
   * Claude badge clean of conflict-resolution activity. */
  conflictStateFor?: (id: { owner: string; repo: string; number: number }) => { kind: 'running' | 'failed' | 'success' } | null;
  /** Click handler for the conflict badge. Fire-and-forget; the hook
   * reflects state changes via `conflictStateFor`. */
  onResolveConflicts?: (id: { owner: string; repo: string; number: number }) => void;
  /** Per-PR fix-CI state. When 'running', the CiBadge replaces its icon
   * with a spinner so the row signals an in-flight fix attempt. */
  ciFixStateFor?: (id: { owner: string; repo: string; number: number }) => { kind: 'running' | 'failed' | 'success' | 'no-failures' | 'no-changes' } | null;
  /** Whether a rebase is currently running for this PR. When true, a
   *  Rebasing badge renders in the row's status cluster. */
  rebasingFor?: (id: { owner: string; repo: string; number: number }) => boolean;
  /** When set, clicking the CI badge on a row opens the per-check
   * breakdown drawer for that PR. */
  onOpenCiChecks?: (id: { owner: string; repo: string; number: number }) => void;
  /** When set, each row renders a "Merge when ready" toggle button. Used on
   * the My PRs tab. The callback toggles auto-merge for that PR. */
  onToggleAutoMerge?: (id: { owner: string; repo: string; number: number; currentlyEnabled: boolean }) => void;
  /** When set, rows for PRs in a fresh-eyes-eligible repo render an eye
   * icon that applies the fresh-eyes label. The parent decides which
   * repos are eligible; PRList only needs the callback + the label
   * string (used to check `p.labels` for the already-applied case). */
  freshEyes?: {
    label: string;
    repos: string[];
    onRequest: (id: { owner: string; repo: string; number: number }) => Promise<void>;
  };
  /** When true, each row renders a small "copy PR link" button. Used on the
   * My PRs tab — handy for pasting your own PRs into Slack / Jira / etc. */
  showCopyLink?: boolean;
  /** Tag-driven workflows the row may surface as pill buttons. Each
   *  workflow is rendered if it matches the row's title-tag + ciStatus. */
  workflows?: PrWorkflow[];
  /** Latest state for a given (workflow, PR) so the button can spin while
   *  running, dim while errored, etc. */
  workflowStateFor?: (workflowId: string, id: { owner: string; repo: string; number: number }) => WorkflowRun | null;
  /** Invoked when the user clicks a workflow pill. */
  onRunWorkflow?: (workflow: PrWorkflow, pr: TrackedPR) => void;
}

/** Per-row copy button: copies the PR's github.com URL and flashes a checkmark
 * for ~1.2s. Stops propagation so the click doesn't also open the drawer. */
function CopyLinkButton({ owner, repo, number }: { owner: string; repo: string; number: number }) {
  const [copied, setCopied] = useState(false);
  const url = `https://github.com/${owner}/${repo}/pull/${number}`;
  return (
    <button
      type="button"
      className={`pr-row-copy has-tooltip${copied ? ' pr-row-copy-copied' : ''}`}
      onClick={async (e) => {
        e.stopPropagation();
        try {
          await navigator.clipboard.writeText(url);
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        } catch { /* clipboard may be unavailable in some contexts */ }
      }}
      data-tooltip={copied ? 'Copied!' : 'Copy PR link'}
      aria-label="Copy PR link"
    >
      {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
    </button>
  );
}

/** Per-row eye-icon button that applies the fresh-eyes label so the
 *  automated reviewer picks the PR up. Idle → running (spinner) →
 *  applied (checkmark, then hides). Stops propagation so the click
 *  doesn't also open the drawer. */
function RequestFreshEyesButton({ onClick, alreadyApplied, label }: { onClick: () => Promise<void>; alreadyApplied: boolean; label: string }) {
  const [state, setState] = useState<'idle' | 'running' | 'applied' | 'failed'>('idle');
  if (alreadyApplied || state === 'applied') return null;
  const isRunning = state === 'running';
  return (
    <button
      type="button"
      className={`pr-row-fresh-eyes has-tooltip${isRunning ? ' pr-row-fresh-eyes-running' : ''}`}
      disabled={isRunning}
      onClick={async (e) => {
        e.stopPropagation();
        setState('running');
        try {
          await onClick();
          setState('applied');
        } catch {
          setState('failed');
          setTimeout(() => setState('idle'), 2000);
        }
      }}
      data-tooltip={state === 'failed' ? `Couldn't apply "${label}"` : `Request fresh-eyes review (adds "${label}" label)`}
      aria-label={`Request fresh-eyes review — adds ${label} label`}
    >
      <EyeIcon size={14} />
    </button>
  );
}

export function PRList({ prs, mode, onOpen, selection, aiStateFor, conflictStateFor, onResolveConflicts, ciFixStateFor, rebasingFor, onOpenCiChecks, onToggleAutoMerge, showCopyLink, workflows, workflowStateFor, onRunWorkflow, freshEyes }: Props) {
  const filtered = mode === 'untouched-only' ? prs.filter((p) => p.status === 'untouched') : prs;
  // Only rows with failing CI can be blocked by Danger, so only those cost a lookup.
  const dangerApprovals = useDangerApprovals(filtered.filter((p) => (p.ciStatus === 'FAILURE' || p.ciStatus === 'ERROR') && p.source !== 'local'));
  if (filtered.length === 0) {
    return <p className="empty">No PRs to review.</p>;
  }
  // When any row in the list is selectable, every row needs the 3-column grid
  // template so columns line up — non-selectable rows render an empty cell in
  // the checkbox slot.
  const anySelectable = selection
    ? filtered.some((p) => selection.isSelectable?.({ owner: p.owner, repo: p.repo, number: p.number }) ?? true)
    : false;
  return (
    <ul className="pr-list">
      {filtered.map((p) => {
        // Carry the source-tagging fields through so the drawer can route local
        // entries to /api/local/* instead of GitHub.
        const id: Identity = {
          owner: p.owner,
          repo: p.repo,
          number: p.number,
          source: p.source,
          branch: p.branch,
          localPath: p.localPath,
        };
        const key = prKey(id);
        const rowSelectable = selection ? (selection.isSelectable?.(id) ?? true) : false;
        const selected = selection?.selectedKeys.has(key) ?? false;
        const opened = formatOpenedAt(p.createdAt);
        return (
          <li
            key={key}
            className={`pr-row${anySelectable ? ' pr-row-selectable' : ''}${selected ? ' pr-row-selected' : ''}`}
            onClick={() => onOpen(id)}
          >
            {anySelectable && (rowSelectable && selection ? (
              <label className="pr-row-checkbox" onClick={(e) => e.stopPropagation()}>
                <input
                  type="checkbox"
                  checked={selected}
                  onChange={() => selection.onToggle(id)}
                  aria-label={`Select ${p.title}`}
                />
              </label>
            ) : (
              <span className="pr-row-checkbox-spacer" aria-hidden="true" />
            ))}
            <span className="pr-text">
              <span className="pr-title-row">
                <span className="pr-title">{p.title}</span>
                <LabelChips labels={p.labels} max={4} />
              </span>
              <span className="pr-meta">
                {p.owner}/{p.repo}#{p.number} · {p.authorLogin ?? 'unknown'}{opened ? ` · ${opened}` : ''}
              </span>
            </span>
            <span className="pr-badges">
              <AIBadge state={aiStateFor?.({ owner: p.owner, repo: p.repo, number: p.number }) ?? null} />
              {/* Merge conflicts get the leading position in the left-of-CI
                  cluster — they block forward progress regardless of CI or
                  review state, so this is the first signal worth seeing. */}
              <ConflictBadge
                hasConflicts={p.hasConflicts}
                state={conflictStateFor?.({ owner: p.owner, repo: p.repo, number: p.number })?.kind === 'running' ? 'running'
                  : conflictStateFor?.({ owner: p.owner, repo: p.repo, number: p.number })?.kind === 'failed' ? 'failed'
                  : 'idle'}
                onClick={onResolveConflicts ? () => onResolveConflicts({ owner: p.owner, repo: p.repo, number: p.number }) : undefined}
              />
              {/* Rebase indicator — session-only, appears only while the
                  drawer-fired rebase is in flight for this PR. Renders
                  next to Conflicts because both live on the branch-state
                  axis. */}
              <RebaseBadge running={rebasingFor?.({ owner: p.owner, repo: p.repo, number: p.number }) ?? false} />
              {/* Draft + Closed + Approved are the GhStatus values we surface
                  left-of-CI — Draft gates reviewability, Closed flags the PR
                  is dead, and Approved is high-signal "ready to merge". Other
                  states (merged, changes-requested) render to the right of CI. */}
              {(p.ghStatus === 'draft' || p.ghStatus === 'closed' || p.ghStatus === 'approved') && (
                <GhStatusBadge status={p.ghStatus} approvers={p.approvers} />
              )}
              {/* StatusBadge returns null for 'untouched' (the default state),
                  so this just renders Reviewed / Approved chips when set. Sits
                  to the left of CI so my own state on the PR is the first
                  signal in the cluster. Suppress the local 'approved' badge
                  when GitHub already shows its own approved check — otherwise
                  the row renders two identical green checks. */}
              {!(p.status === 'approved' && p.ghStatus === 'approved') && (
                <StatusBadge status={p.status} />
              )}
              {/* A failure that is only Danger waiting on an owning team isn't broken CI: show the team chip instead. */}
              {!dangerApprovals[dangerKey(p)]?.approvalOnly && (
                <CiBadge
                  status={p.ciStatus}
                  url={p.ciUrl}
                  counts={p.ciCounts}
                  fixing={ciFixStateFor?.({ owner: p.owner, repo: p.repo, number: p.number })?.kind === 'running'}
                  onClick={onOpenCiChecks ? () => onOpenCiChecks({ owner: p.owner, repo: p.repo, number: p.number }) : undefined}
                />
              )}
              {dangerApprovals[dangerKey(p)]?.teams.map((t) => <DangerTeamChip key={t.name} team={t} />)}
              {dangerApprovals[dangerKey(p)]?.reviewsRequired && <DangerReviewsChip reviews={dangerApprovals[dangerKey(p)]!.reviewsRequired!} />}
              {p.ghStatus !== 'draft' && p.ghStatus !== 'closed' && p.ghStatus !== 'approved' && (
                <GhStatusBadge status={p.ghStatus} approvers={p.approvers} />
              )}
              {/* Tag-driven workflows: a pill button per workflow whose tag
                  + ciStatus match this row. Only rendered when the parent
                  passes `workflows` (My PRs tab only in v1). */}
              {workflows && workflows.length > 0 && onRunWorkflow && workflows
                .filter((w) => workflowMatches(w, { title: p.title ?? '', ciStatus: p.ciStatus ?? null }))
                .map((w) => (
                  <WorkflowButton
                    key={w.id}
                    workflow={w}
                    state={workflowStateFor ? workflowStateFor(w.id, { owner: p.owner, repo: p.repo, number: p.number }) : null}
                    onClick={() => onRunWorkflow(w, p)}
                  />
                ))}
              {/* My PRs tab: per-row "Copy PR link" button. Renders to the
                  left of the auto-merge toggle so both action icons sit in
                  the same trailing cluster. */}
              {showCopyLink && (
                <CopyLinkButton owner={p.owner} repo={p.repo} number={p.number} />
              )}
              {freshEyes && freshEyes.repos.includes(p.repo) && freshEyes.label && p.ghStatus !== 'merged' && p.ghStatus !== 'closed' && (
                <RequestFreshEyesButton
                  label={freshEyes.label}
                  alreadyApplied={p.labels.some((l) => l.name === freshEyes.label)}
                  onClick={() => freshEyes.onRequest({ owner: p.owner, repo: p.repo, number: p.number })}
                />
              )}
              {/* My PRs tab: per-row "Merge when ready" toggle. Clicking the
                  button stops propagation so it doesn't also open the drawer.
                  Three visual states:
                   - default: outlined green (not enabled)
                   - on:       filled green   (auto-merge enabled, not yet queued)
                   - queued:   filled amber + queue icon (in the merge queue) */}
              {onToggleAutoMerge && p.ghStatus !== 'merged' && p.ghStatus !== 'closed' && (() => {
                // trunkInQueue is the authoritative "queued" signal for
                // Trunk-managed repos (GitHub's mergeQueueEntry is always
                // null there). It's also a stronger signal than autoMergeEnabled
                // for non-Trunk repos when set, which it won't be — so this
                // OR is safe everywhere.
                const queued = !!p.mergeQueueQueued || !!p.trunkInQueue;
                const enabled = !!p.autoMergeEnabled || !!p.trunkInQueue;
                const cls = queued ? 'pr-row-automerge pr-row-automerge-queued' : enabled ? 'pr-row-automerge pr-row-automerge-on' : 'pr-row-automerge';
                const label = queued ? 'Queued — click to cancel'
                  : enabled ? 'Cancel merge when ready'
                  : 'Merge when ready';
                return (
                  <button
                    type="button"
                    className={`${cls} has-tooltip`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleAutoMerge({ owner: p.owner, repo: p.repo, number: p.number, currentlyEnabled: enabled || queued });
                    }}
                    data-tooltip={label}
                    aria-label={label}
                  >
                    {queued ? <GitMergeQueueIcon size={16} /> : <GitMergeIcon size={16} />}
                  </button>
                );
              })()}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
