import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { createChatQueue } from './chatQueue.js';
import { claudeStream } from './claudeStream.js';
import { gitExec } from './gitExec.js';
import { prRefKey, readColumnHeader, type CellAddress, type PrRef } from './trackerMarkdown.js';
import { resolveRepoCwd } from '../routes/pulls.js';

export type WorkJobState = 'queued' | 'running' | 'writing' | 'done' | 'failed' | 'aborted';

export type WorkJobEvent =
  | { type: 'state'; state: WorkJobState }
  | { type: 'delta'; text: string }
  | { type: 'tool'; name: string; summary: string }
  | { type: 'pr'; url: string; ref: PrRef }
  | { type: 'error'; message: string };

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
  prompt: string;
  events: WorkJobEvent[];
}

export interface StartWorkJobInput {
  issue: PrRef;
  cell: CellAddress;
  rowLabel: string;
  rowText: string;
  repo: { owner: string; repo: string };
  repoPath: string;
  issueTitle: string;
  issueBody: string;
  notes?: string;
}

/** Runs after the `pr` event while the job is in state `writing`; `done` follows
 * when it resolves, `failed` if it throws. */
export type AfterPrHook = (
  job: WorkJob,
  pr: { url: string; ref: PrRef },
  ctx: { input: StartWorkJobInput; signal: AbortSignal },
) => Promise<void>;

const MAX_EVENTS = 2000;
const RETENTION_MS = 24 * 60 * 60 * 1000;
const CLAUDE_TIMEOUT_MS = 3_600_000;
// Short enough that SIGKILL lands inside the server's shutdown grace.
const CLAUDE_KILL_GRACE_MS = 1000;
const ALLOWED_TOOLS = ['Read', 'Edit', 'Write', 'Bash', 'Glob', 'Grep'];
const FINISHED: ReadonlySet<WorkJobState> = new Set(['done', 'failed', 'aborted']);

interface JobRecord {
  job: WorkJob;
  listeners: Set<(e: WorkJobEvent) => void>;
  finishedAt?: number;
}

const jobs = new Map<string, JobRecord>();
const WORKTREE_PREFIX = 'connor-review-work-';
// Jobs whose runJob has started and not yet finished (cleanup included).
const active = new Set<Promise<void>>();
// Its own queue (key = job id) so long work runs never starve the chat queue.
export const MAX_CONCURRENT_WORK_JOBS = 3;
let workQueue = createChatQueue(MAX_CONCURRENT_WORK_JOBS);
let afterPrHook: AfterPrHook | undefined;
let persistDir: string | undefined;

export function defaultJobsDir(): string {
  return process.env.CONNOR_REVIEW_JOBS_DIR ?? join(homedir(), '.connor-review', 'jobs');
}

/** Saves every job to `<dir>/<id>.json` on each state change and loads the saved ones back.
 * Jobs that were unfinished when the previous process died come back as failed. */
export function enableWorkJobPersistence(dir: string = defaultJobsDir()): void {
  persistDir = dir;
  mkdirSync(dir, { recursive: true });
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    let rec: JobRecord;
    try {
      const saved = JSON.parse(readFileSync(join(dir, name), 'utf8')) as { job: WorkJob; finishedAt?: number };
      rec = { job: saved.job, listeners: new Set(), finishedAt: saved.finishedAt };
    } catch (e) {
      console.warn(`[work-jobs] skipping unreadable saved job ${name}:`, (e as Error).message);
      continue;
    }
    jobs.set(rec.job.id, rec);
    if (!FINISHED.has(rec.job.state)) fail(rec, LOST_JOB_ERROR);
  }
  prune();
}

const LOST_JOB_ERROR = 'Lost — the work runner restarted while this job was running';

function persist(rec: JobRecord): void {
  if (!persistDir) return;
  const file = join(persistDir, `${rec.job.id}.json`);
  try {
    writeFileSync(`${file}.tmp`, JSON.stringify({ job: rec.job, finishedAt: rec.finishedAt }));
    renameSync(`${file}.tmp`, file);
  } catch (e) {
    console.warn(`[work-jobs] could not save job ${rec.job.id}:`, (e as Error).message);
  }
}

function forget(id: string): void {
  jobs.delete(id);
  if (persistDir) rmSync(join(persistDir, `${id}.json`), { force: true });
}

export function setAfterPrHook(hook: AfterPrHook | undefined): void {
  afterPrHook = hook;
}

export function __resetWorkJobs(): void {
  workQueue.abortAll();
  workQueue = createChatQueue(MAX_CONCURRENT_WORK_JOBS);
  jobs.clear();
  active.clear();
  issueListeners.clear();
  afterPrHook = undefined;
  persistDir = undefined;
}

/** Aborts every queued and running job (killing claude via its signal) and
 * resolves once running jobs have finished, worktree cleanup included. */
export async function abortAllWorkJobs(): Promise<void> {
  const pending = [...active];
  workQueue.abortAll();
  await Promise.allSettled(pending);
}

/** Best-effort removal of `<dir>/connor-review-work-*` worktree dirs left by a
 * previous process; dirs of this process's live jobs are kept. */
export function removeStaleWorktreeDirs(dir: string = tmpdir()): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const owner = jobs.get(name.slice(WORKTREE_PREFIX.length));
    if (!name.startsWith(WORKTREE_PREFIX) || (owner && !FINISHED.has(owner.job.state))) continue;
    try {
      rmSync(resolvePath(dir, name), { recursive: true, force: true });
    } catch (e) {
      console.warn(`[work-jobs] could not remove stale worktree ${name}:`, (e as Error).message);
    }
  }
}

function prune(): void {
  const cutoff = Date.now() - RETENTION_MS;
  for (const [id, rec] of jobs) {
    if (rec.finishedAt !== undefined && rec.finishedAt < cutoff) forget(id);
  }
}

type IssueListener = (jobId: string, e: WorkJobEvent) => void;
// Keyed by lowercased `owner/repo#n`: one browser stream per issue instead of one per job.
const issueListeners = new Map<string, Set<IssueListener>>();

/** Live events of every job on `issueKey`, including jobs started later; replay history from `job.events`. */
export function subscribeIssue(issueKey: string, fn: IssueListener): () => void {
  const key = issueKey.toLowerCase();
  let set = issueListeners.get(key);
  if (!set) issueListeners.set(key, (set = new Set()));
  set.add(fn);
  return () => {
    set!.delete(fn);
    if (set!.size === 0) issueListeners.delete(key);
  };
}

function emit(rec: JobRecord, e: WorkJobEvent): void {
  const { events } = rec.job;
  events.push(e);
  if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
  for (const fn of issueListeners.get(prRefKey(rec.job.issue).toLowerCase()) ?? []) {
    try {
      fn(rec.job.id, e);
    } catch (err) {
      console.warn('[work-jobs] issue listener threw:', (err as Error).message);
    }
  }
  for (const fn of rec.listeners) {
    // A listener (e.g. a dead SSE socket) must never break or misstate the job.
    try {
      fn(e);
    } catch (err) {
      console.warn('[work-jobs] listener threw:', (err as Error).message);
    }
  }
}

function setState(rec: JobRecord, state: WorkJobState): void {
  rec.job.state = state;
  if (FINISHED.has(state)) rec.finishedAt = Date.now();
  emit(rec, { type: 'state', state });
  persist(rec);
  if (FINISHED.has(state)) rec.listeners.clear();
}

function fail(rec: JobRecord, message: string): void {
  rec.job.error = message;
  emit(rec, { type: 'error', message });
  setState(rec, 'failed');
}

const PR_URL_LINE_RE = /^\s*PR_URL:\s*(\S+)\s*$/gm;
const PR_URL_RE = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)\/?$/;

function parsePrUrl(text: string): { url: string; ref: PrRef } | null {
  const lines = [...text.matchAll(PR_URL_LINE_RE)];
  const url = lines.at(-1)?.[1];
  const m = url ? PR_URL_RE.exec(url) : null;
  if (!url || !m) return null;
  return { url, ref: { owner: m[1], repo: m[2], number: Number(m[3]) } };
}

/** Why a run ended without a PR, in Claude's own words (its closing lines). */
function noPrMessage(text: string): string {
  const reply = text.replace(PR_URL_LINE_RE, '').trim();
  if (!reply) return 'Claude finished without opening a PR and without explaining why.';
  const tail = reply.length > 600 ? `…${reply.slice(-600).replace(/^\S*\s/, '')}` : reply;
  return `Claude finished without opening a PR. Its last words:\n${tail}`;
}

const sameRepo = (a: { owner: string; repo: string }, b: { owner: string; repo: string }) =>
  a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase();

// Lowercase: the remote's push rules reject branch names with uppercase letters.
function branchSafe(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '') || 'row';
}

/** The issue title's leading `[TAG] ` (with trailing space), or '' when it has none. */
function titleTag(issueTitle: string): string {
  const tag = /^\s*(\[[^\]]+\])/.exec(issueTitle)?.[1];
  return tag ? `${tag} ` : '';
}

function buildPrompt(input: StartWorkJobInput): string {
  const header = readColumnHeader(input.issueBody, input.cell) ?? `column ${input.cell.columnIndex + 1}`;
  const issueRef = sameRepo(input.repo, input.issue) ? `#${input.issue.number}` : prRefKey(input.issue);
  return [
    `You are implementing one planned row of GitHub tracker issue ${prRefKey(input.issue)} ("${input.issueTitle}").`,
    'The issue body below is your instructions: follow its plan and conventions.',
    '',
    '<issue_body>',
    input.issueBody,
    '</issue_body>',
    '',
    'The row you are implementing:',
    '<row>',
    input.rowText,
    '</row>',
    '',
    ...(input.notes ? [
      'Extra instructions from the user for this row. Where they conflict with the issue plan, follow them; the Rules below still apply.',
      '<user_notes>',
      input.notes,
      '</user_notes>',
      '',
    ] : []),
    `The PR you open goes in this row's "${header}" column (row ${input.rowLabel}).`,
    '',
    'Rules:',
    `- Implement ONLY row ${input.rowLabel}, scoped to the "${header}" column. Do not touch other rows' work.`,
    '- You are in a fresh git worktree on a new branch cut from the default branch. Commit your work there.',
    '- Push with: git push -u origin HEAD',
    `- Open a draft PR with: gh pr create --draft --title "${titleTag(input.issueTitle)}${input.rowLabel} <scope>" --body "<summary>"`,
    `  where <scope> is a short description of this row's change. Keep the title's prefix exactly as given.`,
    `  The body must mention "Part of ${issueRef}".`,
    '- Do not edit the issue itself: once you print PR_URL, connor-review writes the PR into this row\'s tracker cell for you. Don\'t report the tracker as not updated.',
    '- The final line of your reply must be exactly: PR_URL: <url>',
  ].join('\n');
}

async function runJob(rec: JobRecord, input: StartWorkJobInput, repoCwd: string, signal: AbortSignal): Promise<void> {
  const { job } = rec;
  const worktreePath = resolvePath(tmpdir(), `${WORKTREE_PREFIX}${job.id}`);
  const branch = `issues2/${job.issue.number}-${branchSafe(job.rowLabel)}-${randomBytes(3).toString('hex')}`;
  let worktreeAdded = false;
  const baseRef = `refs/connor-review/work/${job.id}`;
  let baseRefCreated = false;
  const checkAborted = () => {
    if (signal.aborted) throw new Error('aborted');
  };

  setState(rec, 'running');
  try {
    const headRef = (await gitExec(['symbolic-ref', 'refs/remotes/origin/HEAD'], { cwd: repoCwd })).trim();
    const defaultBranch = headRef.replace(/^refs\/remotes\/origin\//, '');
    // Only the default branch (a full fetch of a big monorepo is slow and churns case-colliding
    // branches on macOS), into a ref of this job's own so concurrent jobs and IDE fetches
    // never race on `origin/<default>`'s ref lock (`--refmap=` stops git updating it on the side).
    await gitExec(['fetch', '--no-prune', '--refmap=', 'origin', `+refs/heads/${defaultBranch}:${baseRef}`], { cwd: repoCwd });
    baseRefCreated = true;
    checkAborted();
    // Clears metadata of worktrees whose dirs a crashed or killed run left behind.
    await gitExec(['worktree', 'prune'], { cwd: repoCwd });
    checkAborted();
    worktreeAdded = true; // set before the add so a half-made worktree is still cleaned up
    await gitExec(['worktree', 'add', '-b', branch, worktreePath, baseRef], { cwd: repoCwd });
    checkAborted();

    const result = await claudeStream(job.prompt, {
      session: { mode: 'new', id: randomUUID() },
      cwd: worktreePath,
      model: 'claude-opus-5-5',
      allowedTools: ALLOWED_TOOLS,
      permissionMode: 'bypassPermissions',
      timeoutMs: CLAUDE_TIMEOUT_MS,
      processGroup: true,
      killGraceMs: CLAUDE_KILL_GRACE_MS,
      signal,
      worker: { kind: 'Work job', label: `${job.issue.owner}/${job.issue.repo}#${job.issue.number} · ${job.rowLabel}`, queueKey: job.id },
      onEvent: (e) => emit(rec, e),
    });

    // Record a PR that already exists even if an abort landed late.
    const pr = parsePrUrl(result.text);
    const wrongRepo = pr !== null && !sameRepo(pr.ref, job.repo);
    if (pr && !wrongRepo) {
      job.prUrl = pr.url;
      emit(rec, { type: 'pr', url: pr.url, ref: pr.ref });
    }
    checkAborted();
    if (!pr) {
      fail(rec, noPrMessage(result.text));
      return;
    }
    if (wrongRepo) {
      fail(rec, `PR_URL points to ${pr.ref.owner}/${pr.ref.repo}, expected ${job.repo.owner}/${job.repo.repo} (${pr.url})`);
      return;
    }
    if (afterPrHook) {
      setState(rec, 'writing');
      await afterPrHook(job, pr, { input, signal });
    }
    setState(rec, 'done');
  } catch (e) {
    if (signal.aborted) setState(rec, 'aborted');
    else fail(rec, e instanceof Error ? e.message : String(e));
  } finally {
    // The branch is kept: if the run got far enough to matter, it was pushed.
    if (worktreeAdded) await removeWorktree(repoCwd, worktreePath);
    if (baseRefCreated) {
      await gitExec(['update-ref', '-d', baseRef], { cwd: repoCwd })
        .catch((e) => console.warn(`[work-jobs] could not delete ${baseRef}:`, (e as Error).message));
    }
  }
}

async function removeWorktree(repoCwd: string, worktreePath: string): Promise<void> {
  try {
    await gitExec(['worktree', 'remove', '--force', worktreePath], { cwd: repoCwd });
  } catch (e) {
    try {
      if (existsSync(worktreePath)) rmSync(worktreePath, { recursive: true, force: true });
    } catch { /* give up */ }
    console.warn(`[work-jobs] worktree cleanup failed for ${worktreePath}:`, (e as Error).message);
  }
}

export function startWorkJob(input: StartWorkJobInput): WorkJob {
  const repoCwd = resolveRepoCwd(input.repoPath);
  if (!repoCwd) throw new Error('NO_CHECKOUT');
  prune();

  const job: WorkJob = {
    id: randomUUID(),
    issue: input.issue,
    cell: input.cell,
    rowLabel: input.rowLabel,
    repo: input.repo,
    state: 'queued',
    createdAt: Date.now(),
    prompt: buildPrompt(input),
    events: [],
  };
  const rec: JobRecord = { job, listeners: new Set() };
  jobs.set(job.id, rec);
  setState(rec, 'queued');

  const { done } = workQueue.enqueue({ key: job.id, run: (signal) => {
    const run = runJob(rec, input, repoCwd, signal);
    active.add(run);
    void run.finally(() => active.delete(run));
    return run;
  } });
  // runJob never throws, so this only fires when the job is aborted while queued.
  done.catch(() => {
    if (!FINISHED.has(job.state)) setState(rec, 'aborted');
  });
  return job;
}

export function listWorkJobs(issueKey?: string): WorkJob[] {
  prune();
  const all = [...jobs.values()].map((r) => r.job);
  if (issueKey === undefined) return all;
  const key = issueKey.toLowerCase();
  return all.filter((j) => prRefKey(j.issue).toLowerCase() === key);
}

/** The unfinished job already working on `cell` of `issue`, if any. */
export const workQueueStats = () => workQueue.stats();

export function findActiveWorkJob(issue: PrRef, cell: CellAddress): WorkJob | undefined {
  return listWorkJobs(prRefKey(issue)).find((j) => !FINISHED.has(j.state)
    && j.cell.tableIndex === cell.tableIndex && j.cell.rowIndex === cell.rowIndex && j.cell.columnIndex === cell.columnIndex);
}

export function getWorkJob(id: string): WorkJob | undefined {
  return jobs.get(id)?.job;
}

export function abortWorkJob(id: string): boolean {
  const rec = jobs.get(id);
  if (!rec || FINISHED.has(rec.job.state)) return false;
  return workQueue.abort(id);
}

const DISMISSABLE: ReadonlySet<WorkJobState> = new Set(['failed', 'aborted']);

/** Forgets failed or aborted jobs; returns the ids actually removed. */
export function dismissWorkJobs(ids: string[]): string[] {
  const removed: string[] = [];
  for (const id of ids) {
    const rec = jobs.get(id);
    if (rec && DISMISSABLE.has(rec.job.state)) {
      forget(id);
      removed.push(id);
    }
  }
  return removed;
}

/** Live events only; replay history from `job.events`. */
export function subscribe(id: string, fn: (e: WorkJobEvent) => void): () => void {
  const rec = jobs.get(id);
  if (!rec || FINISHED.has(rec.job.state)) return () => {};
  rec.listeners.add(fn);
  return () => { rec.listeners.delete(fn); };
}

/** Test-only: how many live listeners a job holds. */
export function __listenerCount(id: string): number {
  return jobs.get(id)?.listeners.size ?? 0;
}
