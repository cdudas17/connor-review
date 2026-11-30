export type PRStatus = 'untouched' | 'reviewed' | 'approved';

export type GhStatus = 'draft' | 'open' | 'changes-requested' | 'approved' | 'merged' | 'closed';

export type CiStatus = 'SUCCESS' | 'FAILURE' | 'PENDING' | 'ERROR' | 'EXPECTED' | null;

export interface PRLabel { name: string; color: string; }
export interface PRAssignee { login: string; avatarUrl: string | null; url: string | null; }

/** Top-level review submission (the "Approved with comment" / "Commented" summary text). */
export interface ReviewSummary {
  id: string;
  state: 'COMMENTED' | 'APPROVED' | 'CHANGES_REQUESTED' | 'DISMISSED' | 'PENDING';
  body: string;
  bodyHtml: string;
  authorLogin: string | null;
  authorAvatarUrl: string | null;
  createdAt: string;
  url: string;
}

/** Top-level "conversation" comment on a PR — same shape as an issue
 *  comment, not anchored to the diff (that's a `ReviewThread`). */
export interface PrComment {
  id: string;
  bodyHtml: string;
  createdAt: string;
  url: string | null;
  authorLogin: string | null;
  authorAvatarUrl: string | null;
  authorUrl: string | null;
}

export interface TrackedPR {
  owner: string;
  repo: string;
  number: number;
  title: string;
  authorLogin: string | null;
  status: PRStatus;
  /** GitHub-side status (Draft/Open/Approved/etc.). null until meta is fetched. null for local entries. */
  ghStatus: GhStatus | null;
  /** Status check rollup from GitHub (covers Buildkite + any other CI). null when unknown / no checks. */
  ciStatus: CiStatus;
  /** URL of the buildkite/monorepo check, when present. */
  ciUrl: string | null;
  /** PR labels (name + GitHub hex color, no leading #). */
  labels: PRLabel[];
  /** Whether this PR is currently in draft state. Used by the Oncall tab. Optional/false for older entries. */
  isDraft?: boolean;
  /** ISO-8601 timestamp of when the PR was opened on GitHub. null until meta is fetched. */
  createdAt: string | null;
  addedAt: number;
  /** Whether "merge when ready" is enabled. Refreshed from meta on drawer open
   * and after a toggle action; falls back to undefined for entries pre-feature. */
  autoMergeEnabled?: boolean;
  /** Whether the PR is currently sitting in the repo's merge queue (a stricter
   * state than autoMergeEnabled). Used for the amber "Queued to merge" visual. */
  mergeQueueQueued?: boolean;
  /** True when GitHub reports the PR as having unresolved merge conflicts. */
  hasConflicts?: boolean;
  /** True when the PR has an active Trunk merge-queue check. Authoritative
   * "in queue" signal for Trunk-managed repos (acme/web, etc.). */
  trunkInQueue?: boolean;
  /** Pass / total CI rollup counts for the GitHub-style "✓ N/M" badge. */
  ciCounts?: { passed: number; total: number };
  /** GitHub logins whose LATEST review on this PR is APPROVED. Surfaced in
   * the approved-checkmark tooltip. */
  approvers?: string[];
  /** Epoch ms when the server-derived fields on this row were last refreshed
   * (either by a list auto-refresh or a drawer meta fetch). Used to ensure
   * the *most recent* data wins — a stale drawer fetch resolving after a
   * newer list refresh no longer overwrites the row. */
  metaFetchedAt?: number;
  /** Discriminator for entries that aren't GitHub PRs. Defaults to 'github' for back-compat. */
  source?: 'github' | 'local';
  /** For local entries: the branch name (the synthetic `number` is derived from it). */
  branch?: string;
  /** For local entries: the absolute path to the working tree. */
  localPath?: string;
}

export interface PullRequestMeta {
  id: string;
  number: number;
  title: string;
  authorLogin: string | null;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  merged: boolean;
  isDraft: boolean;
  /** GitHub's MergeableState — `CONFLICTING` means unresolved merge
   * conflicts. `UNKNOWN` is the transient pre-computed state. */
  mergeable?: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN' | null;
  reviewDecision: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null;
  ciStatus: CiStatus;
  ciUrl: string | null;
  /** Per-check CI rollup for the PR's head commit — flat shape with name,
   * state, optional details URL, and `isFailure` for any non-success
   * terminal state. Used by the "Fix failing CI" flow to count + label
   * failing checks. */
  ciContexts?: Array<{ name: string; state: string | null; url: string | null; isFailure: boolean }>;
  /** Pass / total counts across the rollup contexts (e.g. "9 of 10 passing"). */
  ciCounts?: { passed: number; total: number };
  /** GitHub logins whose LATEST review on this PR is APPROVED. */
  approvers?: string[];
  labels: PRLabel[];
  assignees: PRAssignee[];
  reviews: ReviewSummary[];
  /** Top-level PR conversation comments (issue-style, not diff-anchored).
   *  Interleaved with `reviews` in the drawer's Conversation timeline. */
  comments: PrComment[];
  createdAt: string | null;
  /** Pre-rendered GitHub-flavored markdown HTML for the PR body. Safe — GitHub sanitizes. */
  bodyHtml: string | null;
  /** Id of the viewer's existing pending review on this PR, if any. */
  viewerPendingReviewId: string | null;
  baseRefName: string;
  headRefName: string;
  headSha: string;
  url: string;
  reviewThreads: ReviewThread[];
  /** Auto-merge ("merge when ready") state. null = not enabled. */
  autoMergeRequest?: { mergeMethod: 'MERGE' | 'SQUASH' | 'REBASE'; enabledBy: string | null; enabledAt: string | null } | null;
  /** Whether the viewer can enable auto-merge on this PR. */
  viewerCanEnableAutoMerge?: boolean;
  /** Merge-queue entry — non-null when the PR is in the repo's merge queue.
   * Distinct from auto-merge: a PR can be auto-merge-enabled but not yet in
   * the queue. UI uses this to flip the toggle to its 'queued' visual state. */
  mergeQueueEntry?: { position: number | null; state: string | null } | null;
  /** True when the PR has an active Trunk merge-queue check. Trunk surfaces
   * queue state via a CI check rather than GitHub's mergeQueueEntry, so this
   * is the authoritative "in queue" signal for Trunk-managed repos. */
  trunkInQueue?: boolean;
  /** Discriminator. Defaults to 'github' when omitted. */
  source?: 'github' | 'local';
  /** For local entries: the configured repo name (matches the AppConfig.localRepos key). */
  localRepo?: string;
}

export interface ReviewThread {
  id: string;
  isResolved: boolean;
  /** True when the line this comment was made on has changed in a later commit. */
  isOutdated: boolean;
  path: string;
  line: number | null;
  originalLine: number | null;
  startLine: number | null;
  startSide: 'LEFT' | 'RIGHT' | null;
  diffSide: 'LEFT' | 'RIGHT' | null;
  comments: Array<{ id: string; url?: string | null; authorLogin: string | null; authorAvatarUrl?: string | null; body: string; bodyHtml?: string; createdAt: string; diffHunk?: string | null }>;
}

export type ReviewEvent = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';

export interface StagedInlineComment {
  path: string;
  line: number;
  side: 'LEFT' | 'RIGHT';
  body: string;
  startLine?: number;
  startSide?: 'LEFT' | 'RIGHT';
}

export interface StagedThreadReply {
  threadId: string;
  body: string;
}

export interface ReviewDrafts {
  summary: string;
  inlineComments: StagedInlineComment[];
  replies: StagedThreadReply[];
}

/** PR returned from the team search endpoint. Shape is similar to TrackedPR but tagged. */
export interface TeamPR {
  id: string;
  owner: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  authorLogin: string | null;
  isDraft: boolean;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  merged: boolean;
  reviewDecision: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null;
  ciStatus: CiStatus;
  ciUrl: string | null;
  labels: PRLabel[];
  baseRefName: string;
  headRefName: string;
  headSha: string;
  createdAt: string | null;
  updatedAt: string;
  /** Best-effort flags from the search-result GraphQL — let rows render the
   * correct merge-when-ready visual without first having to open the drawer.
   * Older server builds omit them; treat undefined as "not enabled". */
  autoMergeEnabled?: boolean;
  mergeQueueQueued?: boolean;
  /** True when GitHub reports the PR as having unresolved merge conflicts. */
  hasConflicts?: boolean;
  /** True when this PR has an active Trunk merge-queue check. */
  trunkInQueue?: boolean;
  /** Pass / total CI rollup counts. */
  ciCounts?: { passed: number; total: number };
  /** GitHub logins whose LATEST review on this PR is APPROVED. */
  approvers?: string[];
}

export interface CalendarAttendee {
  email: string | null;
  displayName: string | null;
  responseStatus: string | null;
  isSelf: boolean;
  isOrganizer: boolean;
}

export interface CalendarEvent {
  id: string;
  title: string;
  start: string | null;
  end: string | null;
  isAllDay: boolean;
  status: string | null;
  location: string | null;
  description: string | null;
  htmlLink: string | null;
  attendees: CalendarAttendee[];
  organizer: { email: string | null; displayName: string | null; isSelf: boolean } | null;
  conferenceUri: string | null;
  conferenceName: string | null;
  myResponseStatus: string | null;
}
