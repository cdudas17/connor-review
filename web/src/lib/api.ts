import type { PullRequestMeta, ReviewEvent, StagedInlineComment, TeamPR, CalendarEvent } from '../types.js';

export class ApiCallError extends Error {
  constructor(
    public code: string,
    message: string,
    public status: number,
    /** Whole error body the server returned — preserves fields like
     * `details` / `files` / `stderr` that the route includes when its
     * top-level `message` is too short to be actionable. */
    public payload: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export async function toApiError(res: Response): Promise<ApiCallError> {
  let payload: { code?: string; message?: string } & Record<string, unknown> = {};
  try { payload = await res.json(); } catch { /* ignore */ }
  return new ApiCallError(payload.code ?? 'UNKNOWN', payload.message ?? res.statusText, res.status, payload);
}

async function call<T>(input: string, init?: RequestInit): Promise<T> {
  const res = await fetch(input, init);
  if (!res.ok) throw await toApiError(res);
  const contentType = res.headers.get('content-type') ?? '';
  return contentType.includes('application/json') ? (res.json() as Promise<T>) : ((await res.text()) as unknown as T);
}

export type PrRef = { owner: string; repo: string; number: number };

/** A locally edited issue body not yet pushed to GitHub. */
export interface IssueDraft {
  body: string;
  baseBody: string;
  baseUpdatedAt: string | null;
  savedAt: string;
}
export type CellAddress = { tableIndex: number; rowIndex: number; columnIndex: number };

export interface TrackerSummary {
  owner: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  updatedAt: string;
  completed: number;
  total: number;
}

export interface TrackerNode {
  owner: string;
  repo: string;
  number: number;
  title: string;
  state: 'open' | 'closed';
  url: string;
  completed: number;
  total: number;
  children: TrackerNode[];
  truncated?: true;
}

export interface PrStatus {
  state: 'merged' | 'open' | 'draft' | 'closed';
  ci: 'success' | 'failure' | 'pending' | null;
  title: string;
  url: string;
}

export type WorkJobState = 'queued' | 'running' | 'writing' | 'done' | 'failed' | 'aborted';

export type WorkJobEvent =
  | { type: 'state'; state: WorkJobState }
  | { type: 'delta'; text: string }
  | { type: 'tool'; name: string; summary: string }
  | { type: 'pr'; url: string; ref: PrRef }
  | { type: 'error'; message: string };

/** A work job as listed by the server (history lives on the stream, not here). */
/** `githubTeam` for Danger's team format; `reviewers` for its per-reviewer format. */
export interface DangerTeam { name: string; githubTeam?: string; reviewers?: string[]; slackChannel: string; files: string[] }

/** Who Danger wants an approval from, for tooltips and request messages. */
export function dangerApprover(t: DangerTeam): string {
  return t.githubTeam ?? `a ${t.name} reviewer`;
}
/** Danger's "N approving reviews required" error: any N reviewers, owning team optional. */
export interface DangerReviewsRequired { count: number; files: string[]; owners: string[]; channels: string[] }
/** `approvalOnly`: Danger is the only failing check and its only errors are approval ones. */
export interface DangerApproval { teams: DangerTeam[]; reviewsRequired?: DangerReviewsRequired; approvalOnly: boolean }

export interface WorkJob {
  id: string;
  issue: PrRef;
  cell: CellAddress;
  rowLabel: string;
  repo: { owner: string; repo: string };
  state: WorkJobState;
  createdAt: number;
  prUrl?: string;
  error?: string;
  /** The exact prompt sent to claude. */
  prompt?: string;
}

export interface StartWorkJobInput {
  cell: CellAddress;
  rowLabel: string;
  rowText: string;
  repo: { owner: string; repo: string };
  repoPath: string;
  notes?: string;
}

export type WorkerStatus = 'running' | 'done' | 'failed' | 'timeout' | 'aborted';

/** One `claude -p` process the hub or the work runner spawned. */
export interface WorkerInfo {
  id: string;
  kind: string;
  label: string;
  process: string;
  status: WorkerStatus;
  pid: number | null;
  cwd: string | null;
  model: string | null;
  startedAt: number;
  endedAt: number | null;
  timeoutMs: number;
  toolCount: number;
  lastTool: { name: string; summary: string; at: number } | null;
  costUsd: number | null;
  error: string | null;
  session?: { id: string; mode: 'new' | 'resume' } | null;
}

export type WorkerEvent =
  | { seq: number; at: number; type: 'text'; text: string }
  | { seq: number; at: number; type: 'tool'; name: string; summary: string };

export interface WorkerDetail {
  worker: WorkerInfo;
  /** On a resumed session, only this turn's message. */
  prompt: string;
  systemPrompt?: string | null;
  output: string | null;
  events: WorkerEvent[];
  firstSeq: number;
  /** Only on the first page (`after=0`); null when the session file wasn't found. */
  earlierTurns?: Array<{ at: number; text: string }> | null;
}

export interface WorkerQueueStats { name: string; running: number; waiting: number; concurrency: number }

/** A queue slot with no claude process yet (setting up) or any more (finishing). */
export interface PreparingSlot {
  id: string;
  process: string;
  kind: string;
  label: string;
  phase: 'setting up' | 'finishing';
  startedAt: number;
}

export interface WorkersResponse {
  running: WorkerInfo[];
  preparing: PreparingSlot[];
  /** `turnCostUsd` is this run's own cost; `costUsd` is the CLI's figure, a running total on resumed sessions. */
  recent: Array<WorkerInfo & { turnCostUsd?: number | null }>;
  queues: WorkerQueueStats[];
  /** null when work jobs run in the same process. */
  runnerReachable: boolean | null;
}

export type ReviewState = 'PENDING' | 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED';

interface ReviewSummary { id: string; state: ReviewState; }

export const api = {
  getPullRequest(owner: string, repo: string, number: number, opts?: { fresh?: boolean }): Promise<PullRequestMeta> {
    const qs = opts?.fresh ? '?fresh=1' : '';
    return call<PullRequestMeta>(`/api/pulls/${owner}/${repo}/${number}${qs}`);
  },
  getDiff(owner: string, repo: string, number: number, opts?: { fresh?: boolean }): Promise<string> {
    const qs = opts?.fresh ? '?fresh=1' : '';
    return call<string>(`/api/pulls/${owner}/${repo}/${number}/diff${qs}`);
  },
  /** Create a thread (single inline comment). Pass pullRequestReviewId to attach to a pending review. */
  createThread(owner: string, repo: string, number: number, body: StagedInlineComment & { pullRequestReviewId?: string }) {
    return call<{ id?: string }>(`/api/pulls/${owner}/${repo}/${number}/threads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  },
  /**
   * Create a review. event=PENDING returns the new pending review id (which subsequent
   * thread creations and the submit endpoint use). The other events publish immediately.
   */
  createReview(owner: string, repo: string, number: number, body: {
    event: ReviewEvent | 'PENDING';
    body?: string;
    threads?: StagedInlineComment[];
  }): Promise<ReviewSummary> {
    return call<ReviewSummary>(`/api/pulls/${owner}/${repo}/${number}/reviews`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  },
  /** Submit a pending review with a final event + optional summary body. */
  submitPendingReview(owner: string, repo: string, number: number, reviewId: string, body: {
    event: ReviewEvent;
    body?: string;
  }): Promise<ReviewSummary> {
    return call<ReviewSummary>(`/api/pulls/${owner}/${repo}/${number}/reviews/${reviewId}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  },
  getTeamPRs(opts?: { repo?: string; path?: string; fresh?: boolean }): Promise<{ members: string[]; prs: TeamPR[] }> {
    const qs = new URLSearchParams();
    if (opts?.repo) qs.set('repo', opts.repo);
    if (opts?.path) qs.set('path', opts.path);
    if (opts?.fresh) qs.set('fresh', '1');
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return call(`/api/team/prs${suffix}`);
  },
  getLabeledPRs(label = 'needs-review', opts?: { fresh?: boolean }): Promise<{ label: string; prs: TeamPR[] }> {
    const qs = new URLSearchParams({ label });
    if (opts?.fresh) qs.set('fresh', '1');
    return call(`/api/labeled-prs?${qs.toString()}`);
  },
  getAuthoredPRs(author: string, opts?: { fresh?: boolean }): Promise<{ author: string; prs: TeamPR[] }> {
    const qs = new URLSearchParams({ author });
    if (opts?.fresh) qs.set('fresh', '1');
    return call(`/api/authored-prs?${qs.toString()}`);
  },
  getFileContent(owner: string, repo: string, number: number, path: string, ref: string): Promise<string> {
    const qs = new URLSearchParams({ path, ref });
    return call(`/api/pulls/${owner}/${repo}/${number}/files/content?${qs.toString()}`);
  },
  // ----- Local-branch endpoints (Local tab) -----
  getLocalMeta(repoName: string, localPath: string, branch: string): Promise<PullRequestMeta> {
    const qs = new URLSearchParams({ repo: repoName, path: localPath, branch });
    return call(`/api/local/meta?${qs.toString()}`);
  },
  getLocalDiff(localPath: string, branch: string, opts?: { fresh?: boolean }): Promise<string> {
    const qs = new URLSearchParams({ path: localPath, branch });
    if (opts?.fresh) qs.set('fresh', '1');
    return call(`/api/local/diff?${qs.toString()}`);
  },
  getLocalFileContent(localPath: string, file: string, ref: string): Promise<string> {
    const qs = new URLSearchParams({ path: localPath, file, ref });
    return call(`/api/local/files/content?${qs.toString()}`);
  },
  markReadyForReview(owner: string, repo: string, number: number): Promise<{ id: string; isDraft: boolean }> {
    return call(`/api/pulls/${owner}/${repo}/${number}/ready-for-review`, { method: 'POST' });
  },
  /** Enable GitHub's auto-merge ("merge when ready"). Defaults to SQUASH method. */
  /** `merged: true` when the PR was already mergeable, so the server merged it instead. */
  enableAutoMerge(owner: string, repo: string, number: number, opts?: { mergeMethod?: 'MERGE' | 'SQUASH' | 'REBASE' }): Promise<{ autoMergeRequest: { mergeMethod: 'MERGE' | 'SQUASH' | 'REBASE'; enabledBy: string | null; enabledAt: string | null } | null; merged?: true }> {
    return call(`/api/pulls/${owner}/${repo}/${number}/auto-merge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mergeMethod: opts?.mergeMethod ?? 'SQUASH' }),
    });
  },
  /** Disable GitHub's auto-merge. Idempotent — calling when not enabled is a no-op. */
  disableAutoMerge(owner: string, repo: string, number: number): Promise<{ autoMergeRequest: null }> {
    return call(`/api/pulls/${owner}/${repo}/${number}/auto-merge`, { method: 'DELETE' });
  },
  /** Bounce the user's draft off the review-chat AI backend
   *  (Claude CLI) for feedback. Never posts to GitHub. */
  askAI(
    owner: string,
    repo: string,
    number: number,
    body: {
      draft: string;
      lineRange?: { path: string; startLine?: number; endLine: number; side: 'LEFT' | 'RIGHT' };
      /** Prior turns so the model has chat context on follow-ups. 'claude'
       *  is accepted as a legacy alias for 'ai' — old persisted chats
       *  still carry that role tag. */
      conversation?: Array<{ role: 'user' | 'ai' | 'claude'; body: string }>;
      /** Local checkout path for the repo under review — the CLI runs with
       *  this as its cwd so it can grep the actual codebase. */
      repoPath?: string;
    },
  ): Promise<{ response: string; truncatedDiff?: boolean; tokensUsed?: number }> {
    return call(`/api/pulls/${owner}/${repo}/${number}/ai/ask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  },
  /** Abort the in-flight (or queued) chat turn for this PR. */
  cancelChat(owner: string, repo: string, number: number, kind: 'pulls' | 'issues' = 'pulls'): Promise<{ aborted: boolean }> {
    return call(`/api/${kind}/${owner}/${repo}/${number}/chat`, { method: 'DELETE' });
  },
  /** Close the PR on GitHub without merging. Idempotent — closing an
   * already-closed PR is a no-op. */
  closePR(owner: string, repo: string, number: number): Promise<{ ok: true; state: 'CLOSED' }> {
    return call(`/api/pulls/${owner}/${repo}/${number}/close`, { method: 'POST' });
  },
  /** Post a Trunk merge-bot slash command on the PR. Used for repos in
   * `trunkMergeRepos` where Trunk owns the merge queue (e.g. acme/web).
   * `action: 'enable'` posts `/trunk merge`; `'cancel'` posts `/trunk cancel`. */
  trunkMerge(
    owner: string,
    repo: string,
    number: number,
    body: { action: 'enable' | 'cancel' },
  ): Promise<{ ok: true; action: 'enable' | 'cancel'; body: string }> {
    return call(`/api/pulls/${owner}/${repo}/${number}/trunk-merge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  },
  /** Ask the server to fix the PR's currently failing CI builds in a local
   * worktree: install deps, hand the failing-check list to Claude with
   * Read/Edit/Write/Bash, then commit + push the result. Server returns
   * `{ ok, commitSha, filesChanged, failingChecksFixed }` on success,
   * `{ ok, noFailures: true }` if CI was already green, `{ ok, noChanges: true }`
   * if Claude concluded no edits were necessary, or one of the documented
   * error codes (INSTALL_FAILED, CLAUDE_NOT_INSTALLED, PUSH_FAILED, etc.). */
  fixCi(
    owner: string,
    repo: string,
    number: number,
    body: { repoPath: string },
  ): Promise<
    | { ok: true; commitSha: string; filesChanged: string[]; failingChecksFixed: string[]; noFailures?: undefined; noChanges?: undefined }
    | { ok: true; noFailures: true }
    | { ok: true; noChanges: true }
  > {
    return call(`/api/pulls/${owner}/${repo}/${number}/fix-ci`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  },
  /** Ask the server to auto-resolve this PR's merge conflicts in a local
   * worktree, gate the result through safety checks, and push back to
   * GitHub. `repoPath` must point at the local clone — derive from
   * APP_CONFIG.localRepos. Server returns `{ ok, commitSha }` on success
   * or one of the documented error codes (LEFTOVER_MARKERS,
   * OVERCOMMIT_DETECTED, PUSH_FAILED, CLAUDE_NOT_INSTALLED, etc.). */
  resolveConflicts(
    owner: string,
    repo: string,
    number: number,
    body: { repoPath: string },
  ): Promise<{ ok: true; commitSha: string; trivial?: boolean }> {
    return call(`/api/pulls/${owner}/${repo}/${number}/resolve-conflicts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  },
  /** Rebase the PR's head onto its base, letting Claude resolve any
   *  conflicts that come up along the way. Same tight safety envelope as
   *  resolveConflicts (throwaway worktree, Read/Edit-only, marker +
   *  overcommit checks per rebase step) but multi-step: a rebase can
   *  pause on any conflicting commit. Returns `stepsResolved` so the UI
   *  can show how many rounds it took (0 = trivial no-conflict rebase). */
  rebase(
    owner: string,
    repo: string,
    number: number,
    body: { repoPath: string },
  ): Promise<{ ok: true; commitSha: string; stepsResolved: number; trivial: boolean }> {
    return call(`/api/pulls/${owner}/${repo}/${number}/rebase`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  },
  /** Equivalent to GitHub's "Update branch" button — server hits
   *  `gh api -X PUT repos/.../pulls/N/update-branch`. Merges the PR's
   *  base branch into its head; CI re-runs on the up-to-date branch.
   *  Used by tag-driven workflows. */
  updateBranch(owner: string, repo: string, number: number): Promise<{ ok: true }> {
    return call(`/api/pulls/${owner}/${repo}/${number}/update-branch`, { method: 'POST' });
  },
  /** The viewer's open GitHub issues (assigned + authored, most-recent first).
   * Pass `owner` (e.g. 'acme') to scope the search to a single GitHub org/user. */
  getMyIssues(opts?: { scope?: 'assigned' | 'authored' | 'either'; limit?: number; owner?: string }): Promise<{
    issues: Array<{
      number: number;
      title: string;
      url: string;
      state: 'open' | 'closed';
      authorLogin: string | null;
      repository: string;
      createdAt: string;
      updatedAt: string;
      labels: string[];
    }>;
    scope: string;
    limit: number;
  }> {
    const qs = new URLSearchParams();
    if (opts?.scope) qs.set('scope', opts.scope);
    if (opts?.limit) qs.set('limit', String(opts.limit));
    if (opts?.owner) qs.set('owner', opts.owner);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return call(`/api/issues/mine${suffix}`);
  },
  /** Full detail for a single issue — title + rendered body HTML + metadata.
   * Powers the issue drawer when the user clicks an entry on the Issues tab. */
  getIssue(owner: string, repo: string, number: number): Promise<{
    id: string;
    number: number;
    title: string;
    bodyHtml: string;
    state: 'open' | 'closed';
    authorLogin: string | null;
    authorAvatarUrl: string | null;
    assignees: Array<{ login: string; avatarUrl: string | null; url: string | null }>;
    labels: Array<{ name: string; color: string }>;
    createdAt: string;
    updatedAt: string;
    url: string;
    bodyMarkdown: string;
    parent: { owner: string; repo: string; number: number } | null;
    comments: Array<{
      id: string;
      bodyHtml: string;
      createdAt: string;
      url: string | null;
      authorLogin: string | null;
      authorAvatarUrl: string | null;
      authorUrl: string | null;
    }>;
  }> {
    return call(`/api/issues/${owner}/${repo}/${number}`);
  },
  /** Tracker issues (those with a "## ... tracker" section) the viewer is involved in. */
  /** `fresh` skips the server's 60s cache (manual Refresh). */
  getTrackers(owner?: string, opts?: { fresh?: boolean }): Promise<{ trackers: TrackerSummary[] }> {
    const params = new URLSearchParams();
    if (owner) params.set('owner', owner);
    if (opts?.fresh) params.set('fresh', '1');
    const qs = params.toString();
    return call(`/api/trackers/mine${qs ? `?${qs}` : ''}`);
  },
  /** Sub-issue tree rooted at a tracker issue. */
  syncTracker(owner: string, repo: string, number: number): Promise<{ changed: boolean; target: 'draft' | 'github' }> {
    return call(`/api/issues/${owner}/${repo}/${number}/tracker-sync`, { method: 'POST' });
  },
  getTrackerTree(owner: string, repo: string, number: number): Promise<TrackerNode> {
    return call(`/api/trackers/${owner}/${repo}/${number}/tree`);
  },
  /** Batch PR state + CI for refs across repos; unknown PRs are omitted. Keyed `owner/repo#n`. */
  /** Danger "protected files" approvals per PR, keyed `owner/repo#n` lowercased; PRs without one are omitted. */
  getDangerApprovals(refs: PrRef[], opts?: { fresh?: boolean }): Promise<{ approvals: Record<string, DangerApproval> }> {
    return call('/api/pulls/danger-approvals', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refs, ...(opts?.fresh ? { fresh: true } : {}) }),
    });
  },
  /** `fresh` skips the server's 60s per-PR cache (manual refresh). */
  getPrStatuses(refs: PrRef[], opts?: { fresh?: boolean }): Promise<{ statuses: Record<string, PrStatus> }> {
    return call('/api/trackers/pr-status', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refs, ...(opts?.fresh ? { fresh: true } : {}) }),
    });
  },
  postIssueComment(owner: string, repo: string, number: number, body: string): Promise<{ url: string }> {
    return call(`/api/issues/${owner}/${repo}/${number}/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ body }),
    });
  },
  getIssueDraft(r: PrRef): Promise<{ draft: IssueDraft | null }> {
    return call(`/api/issues/${r.owner}/${r.repo}/${r.number}/draft`);
  },
  /** `baseSavedAt` is the draft's savedAt when the editor opened (null for a new draft); 409 DRAFT_CHANGED if it moved. */
  saveIssueDraft(r: PrRef, body: string, baseSavedAt: string | null): Promise<{ draft: IssueDraft }> {
    return call(`/api/issues/${r.owner}/${r.repo}/${r.number}/draft`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ body, baseSavedAt }),
    });
  },
  discardIssueDraft(r: PrRef): Promise<{ ok: boolean }> {
    return call(`/api/issues/${r.owner}/${r.repo}/${r.number}/draft`, { method: 'DELETE' });
  },
  /** 409 GITHUB_CHANGED (payload.githubBody) when GitHub moved since the draft started, unless `force`. */
  pushIssueDraft(r: PrRef, force = false): Promise<{ ok: boolean }> {
    return call(`/api/issues/${r.owner}/${r.repo}/${r.number}/draft/push`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ force }),
    });
  },
  startWorkJob(owner: string, repo: string, number: number, input: StartWorkJobInput): Promise<{ job: WorkJob }> {
    return call(`/api/issues/${owner}/${repo}/${number}/work`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
  },
  /** Jobs for one issue (`owner/repo#N`) without their event history. */
  listWorkJobs(issueKey: string): Promise<{ jobs: WorkJob[] }> {
    return call(`/api/work-jobs?issue=${encodeURIComponent(issueKey)}`);
  },
  abortWorkJob(id: string): Promise<{ aborted: boolean }> {
    return call(`/api/work-jobs/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },
  getWorkers(): Promise<WorkersResponse> {
    return call('/api/workers');
  },
  /** Events from `after` on, including `after` itself, whose text may have grown. */
  getWorker(id: string, after = 0): Promise<WorkerDetail> {
    return call(`/api/workers/${encodeURIComponent(id)}?after=${after}`);
  },
  stopWorker(id: string): Promise<{ stopped: boolean }> {
    return call(`/api/workers/${encodeURIComponent(id)}/stop`, { method: 'POST' });
  },
  /** Forgets failed/aborted jobs; returns the ids the server removed. */
  dismissWorkJobs(ids: string[]): Promise<{ dismissed: string[] }> {
    return call('/api/work-jobs/dismiss', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids }),
    });
  },
  /** Attach (or replace) labels on a PR.
   *  - mode='add' (default): append; existing labels stay.
   *  - mode='replace': set the label list to exactly `labels`; drops everything else. */
  addLabels(owner: string, repo: string, number: number, labels: string[], opts?: { mode?: 'add' | 'replace' }): Promise<{ ok: boolean }> {
    return call(`/api/pulls/${owner}/${repo}/${number}/labels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ labels, mode: opts?.mode ?? 'add' }),
    });
  },
  /** Remove a single label from a PR by name. Idempotent. */
  removeLabel(owner: string, repo: string, number: number, label: string): Promise<{ ok: boolean; removed: string }> {
    return call(`/api/pulls/${owner}/${repo}/${number}/labels/${encodeURIComponent(label)}`, { method: 'DELETE' });
  },
  replyToThread(owner: string, repo: string, number: number, threadId: string, body: string) {
    return call(`/api/pulls/${owner}/${repo}/${number}/threads/${threadId}/reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ body }),
    });
  },
  /** Bulk-resolve unresolved review threads on a PR. Pass `authorLogin` to
   *  restrict to threads STARTED BY that account (matched against the
   *  first comment's author). No filter → resolves every unresolved
   *  thread. Backs the `resolveThreads` workflow action. */
  resolveThreads(owner: string, repo: string, number: number, opts?: { authorLogin?: string }): Promise<{
    resolved: number;
    resolvedIds: string[];
    matched: number;
    authorLogin: string | null;
    errors: Array<{ threadId: string; message: string }>;
  }> {
    return call(`/api/pulls/${owner}/${repo}/${number}/threads/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ authorLogin: opts?.authorLogin ?? undefined }),
    });
  },
  // --- Calendar (via local gcalcli CLI) ---
  getCalendarAuthStatus(): Promise<{ connected: boolean; configured: boolean; configurationError: string | null }> {
    return call('/api/calendar/auth-status');
  },
  getCalendarEvents(opts?: { start?: string; end?: string }): Promise<{
    events: CalendarEvent[];
    start: string;
    end: string;
  }> {
    const qs = new URLSearchParams();
    if (opts?.start) qs.set('start', opts.start);
    if (opts?.end) qs.set('end', opts.end);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return call(`/api/calendar/events${suffix}`);
  },

  /** Drill into a failing Buildkite CI check: fetches the build's annotations
   * (where rspec / jest / similar agents post failure summaries) so the CI
   * drawer can render per-test failure details inline. */
  getBuildkiteFailures(url: string): Promise<{
    org: string;
    pipeline: string;
    build: string;
    buildWebUrl: string;
    focusedJob: { id: string; name?: string; web_url?: string; state?: string; exit_status?: number | null } | null;
    failedJobs: Array<{ id: string; name?: string; web_url?: string; state?: string; exit_status?: number | null }>;
    /** Every command job in the build — used by the chip grid at the top
     *  of the drilldown. Slim projection to keep the response small. */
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
  }> {
    return call(`/api/buildkite/failures?url=${encodeURIComponent(url)}`);
  },
};
