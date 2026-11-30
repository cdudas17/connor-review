import type { FastifyInstance } from 'fastify';
import { ghExec } from '../lib/ghExec.js';
import { BadParamsError, parsePullParams } from '../lib/parseRouteParams.js';
import {
  extractPrRefs,
  findRowByLabel,
  findTrackerBlock,
  plainCellText,
  prRefKey,
  readCell,
  recomputeStatusLine,
  syncPrMarkers,
  writeCell,
  type CellAddress,
  type PrRef,
} from '../lib/trackerMarkdown.js';
import {
  abortWorkJob,
  dismissWorkJobs,
  findActiveWorkJob,
  getWorkJob,
  listWorkJobs,
  setAfterPrHook,
  startWorkJob,
  subscribe,
  subscribeIssue,
  type AfterPrHook,
  type WorkJob,
  type WorkJobEvent,
} from '../lib/workJobs.js';
import { fetchPrStatuses, sendGhError } from './trackers.js';
import { getDraft, saveDraft, withIssueLock } from '../lib/issueDrafts.js';

const PING_INTERVAL_MS = 15_000;
const FINISHED = new Set(['done', 'failed', 'aborted']);

interface WorkBody {
  cell: CellAddress;
  rowLabel: string;
  rowText: string;
  repo: { owner: string; repo: string };
  repoPath: string;
  notes?: string;
}

const MAX_NOTES = 4000;
const isIndex = (n: unknown) => Number.isInteger(n) && (n as number) >= 0;
const isStr = (s: unknown): s is string => typeof s === 'string';

function validateWorkBody(b: Partial<WorkBody> | undefined): WorkBody {
  const cell = b?.cell;
  if (!cell || !isIndex(cell.tableIndex) || !isIndex(cell.rowIndex) || !isIndex(cell.columnIndex)) {
    throw new BadParamsError('cell needs non-negative integer tableIndex, rowIndex, and columnIndex');
  }
  if (!isStr(b.rowLabel) || !b.rowLabel.trim()) throw new BadParamsError('rowLabel must be a non-empty string');
  if (!isStr(b.rowText)) throw new BadParamsError('rowText must be a string');
  if (!b.repo || !isStr(b.repo.owner) || !b.repo.owner || !isStr(b.repo.repo) || !b.repo.repo) {
    throw new BadParamsError('repo needs owner and repo');
  }
  if (!isStr(b.repoPath) || !b.repoPath) throw new BadParamsError('repoPath must be a non-empty string');
  if (b.notes !== undefined && !isStr(b.notes)) throw new BadParamsError('notes must be a string');
  if (b.notes && b.notes.length > MAX_NOTES) throw new BadParamsError(`notes must be at most ${MAX_NOTES} characters`);
  return {
    cell: { tableIndex: cell.tableIndex, rowIndex: cell.rowIndex, columnIndex: cell.columnIndex },
    rowLabel: b.rowLabel,
    rowText: b.rowText,
    repo: { owner: b.repo.owner, repo: b.repo.repo },
    repoPath: b.repoPath,
    ...(b.notes?.trim() ? { notes: b.notes.trim() } : {}),
  };
}

function trackerBlock(body: string): string {
  const lines = body.split('\n');
  const range = findTrackerBlock(lines);
  return range ? lines.slice(range.h2, range.end).join('\n') : '';
}

function cellValue(issue: PrRef, pr: PrRef): string {
  const sameRepo = pr.owner.toLowerCase() === issue.owner.toLowerCase()
    && pr.repo.toLowerCase() === issue.repo.toLowerCase();
  return `${sameRepo ? '' : `${pr.owner}/${pr.repo}`}#${pr.number} 📝`;
}

const CELL_ERRORS: Record<string, string> = {
  CELL_NOT_EMPTY: 'the tracker cell is already filled',
  CELL_NOT_FOUND: 'the tracker cell no longer exists',
};

const rowLabelAt = (body: string, cell: CellAddress) =>
  plainCellText(readCell(body, { ...cell, columnIndex: 0 }) ?? '');

/** Why `cell` of `body` can't take a new job for row `rowLabel`, or null if it can. */
function cellMismatch(body: string, cell: CellAddress, rowLabel: string): string | null {
  const content = readCell(body, cell);
  if (content === null) return 'That cell is not in the issue\'s Markdown tracker table. Reload the issue and try again.';
  if (content.trim() !== '') return 'That cell is already filled in the issue. Reload the issue to see it.';
  const label = rowLabelAt(body, cell);
  if (label !== rowLabel.trim()) {
    return `That row is "${label}" in the issue's Markdown, not "${rowLabel.trim()}". Reload the issue and try again.`;
  }
  return null;
}

async function syncTrackerBody(body: string, issue: PrRef): Promise<string> {
  const repoRef = { owner: issue.owner, repo: issue.repo };
  const statuses = await fetchPrStatuses(extractPrRefs(trackerBlock(body), repoRef), { fresh: true });
  const states = Object.fromEntries(Object.entries(statuses).map(([k, st]) => [k, st.state]));
  const merged = new Set(Object.keys(states).filter((k) => states[k] === 'merged'));
  return recomputeStatusLine(syncPrMarkers(body, states, repoRef), merged, repoRef);
}

/** Rewrites stale tracker markers in the local draft if there is one, else on GitHub. */
export function syncTracker(issue: PrRef): Promise<{ changed: boolean; target: 'draft' | 'github' }> {
  return withIssueLock(issue, async () => {
    const issuePath = `repos/${issue.owner}/${issue.repo}/issues/${issue.number}`;
    const draft = getDraft(issue);
    const body = draft ? draft.body : (JSON.parse(await ghExec(['api', issuePath])) as { body?: string | null }).body ?? '';
    const target = draft ? 'draft' : 'github';
    if (!findTrackerBlock(body.split('\n'))) return { changed: false, target };
    const next = await syncTrackerBody(body, issue);
    if (next === body) return { changed: false, target };
    if (draft) saveDraft(issue, next);
    else await ghExec(['api', '-X', 'PATCH', issuePath, '-F', 'body=@-'], { input: next });
    return { changed: true, target };
  });
}

/** Writes the job's PR into its tracker cell and refreshes the status line. */
export const writeBackToTracker: AfterPrHook = (job, pr, ctx) => withIssueLock(job.issue, () => writeBack(job, pr, ctx));

const writeBack: AfterPrHook = async (job, pr, { signal }) => {
  const { owner, repo, number } = job.issue;
  const issuePath = `repos/${owner}/${repo}/issues/${number}`;
  const checkAborted = () => {
    if (signal.aborted) throw new Error('aborted');
  };
  try {
    checkAborted();
    // A local draft is where the user is editing, so the job's PR lands there and ships with the next push.
    const draft = getDraft(job.issue);
    // Re-fetched right before writing so edits made during the run survive.
    const body = draft ? draft.body : (JSON.parse(await ghExec(['api', issuePath])) as { body?: string | null }).body ?? '';
    checkAborted();
    // Rows may have been added or removed above this one during the run.
    if (rowLabelAt(body, job.cell) !== job.rowLabel) {
      const rowIndex = findRowByLabel(body, job.cell.tableIndex, job.rowLabel);
      if (rowIndex === null) throw new Error(`row "${job.rowLabel}" is no longer in the tracker table`);
      job.cell = { ...job.cell, rowIndex };
    }
    const next = await syncTrackerBody(writeCell(body, job.cell, cellValue(job.issue, pr.ref)), job.issue);
    checkAborted();
    if (draft) saveDraft(job.issue, next);
    else await ghExec(['api', '-X', 'PATCH', issuePath, '-F', 'body=@-'], { input: next });
  } catch (e) {
    if (signal.aborted) throw e;
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`Could not write ${pr.url} into ${prRefKey(job.issue)}: ${CELL_ERRORS[msg] ?? msg}`);
  }
};

function publicJob(job: WorkJob): Omit<WorkJob, 'events'> {
  const { events: _events, ...rest } = job;
  return rest;
}

export async function registerWorkJobsRoutes(app: FastifyInstance) {
  setAfterPrHook(writeBackToTracker);

  app.post<{ Params: { owner: string; repo: string; number: string } }>(
    '/api/issues/:owner/:repo/:number/tracker-sync',
    async (req, reply) => {
      let issue: PrRef;
      try {
        issue = parsePullParams(req.params);
      } catch (e) {
        if (!(e instanceof BadParamsError)) throw e;
        reply.code(400).send({ code: 'BAD_PARAMS', message: e.message });
        return;
      }
      try {
        return await syncTracker(issue);
      } catch (e) {
        if (sendGhError(e, reply)) return;
        throw e;
      }
    },
  );

  app.post<{ Params: { owner: string; repo: string; number: string }; Body: Partial<WorkBody> }>(
    '/api/issues/:owner/:repo/:number/work',
    async (req, reply) => {
      let issue: PrRef;
      let body: WorkBody;
      try {
        issue = parsePullParams(req.params);
        body = validateWorkBody(req.body);
      } catch (e) {
        if (!(e instanceof BadParamsError)) throw e;
        reply.code(400).send({ code: 'BAD_PARAMS', message: e.message });
        return;
      }
      let fetched: { title?: string; body?: string | null };
      try {
        fetched = JSON.parse(await ghExec(['api', `repos/${issue.owner}/${issue.repo}/issues/${issue.number}`]));
      } catch (e) {
        if (sendGhError(e, reply)) return;
        throw e;
      }
      // The rendered view (and its cell addresses) comes from the draft when one exists.
      const issueBody = getDraft(issue)?.body ?? fetched.body ?? '';
      const mismatch = cellMismatch(issueBody, body.cell, body.rowLabel);
      if (mismatch) {
        reply.code(409).send({ code: 'CELL_MISMATCH', message: mismatch });
        return;
      }
      // Checked after the last await so two concurrent POSTs can't both pass.
      const existing = findActiveWorkJob(issue, body.cell);
      if (existing) {
        reply.code(409).send({ code: 'JOB_EXISTS', message: `Row ${existing.rowLabel} already has a ${existing.state} job for this cell` });
        return;
      }
      try {
        const job = startWorkJob({
          ...body,
          rowLabel: body.rowLabel.trim(),
          issue,
          issueTitle: fetched.title ?? '',
          issueBody,
        });
        return { job };
      } catch (e) {
        if (e instanceof Error && e.message === 'NO_CHECKOUT') {
          reply.code(400).send({ code: 'NO_CHECKOUT', message: `No git checkout at ${body.repoPath}` });
          return;
        }
        throw e;
      }
    },
  );

  app.get<{ Querystring: { issue?: string } }>('/api/work-jobs', async (req) => {
    return { jobs: listWorkJobs(req.query.issue || undefined).map(publicJob) };
  });

  app.delete<{ Params: { id: string } }>('/api/work-jobs/:id', async (req) => {
    return { aborted: abortWorkJob(req.params.id) };
  });

  app.post<{ Body: { ids?: unknown } }>('/api/work-jobs/dismiss', async (req, reply) => {
    const ids = req.body?.ids;
    if (!Array.isArray(ids) || !ids.every((i) => typeof i === 'string')) {
      reply.code(400).send({ code: 'BAD_PARAMS', message: 'ids must be an array of strings' });
      return;
    }
    return { dismissed: dismissWorkJobs(ids) };
  });

  // One connection per issue: browsers allow only ~6 HTTP/1.1 connections per origin, so a
  // stream per job left no room for other requests once 6 jobs were queued or running.
  app.get<{ Querystring: { issue?: string } }>('/api/work-jobs/stream', (req, reply) => {
    const issueKey = req.query.issue;
    if (!issueKey) {
      reply.code(400).send({ code: 'BAD_PARAMS', message: 'issue is required' });
      return;
    }
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': 'http://localhost:5173',
    });
    res.flushHeaders();
    const writable = () => !res.writableEnded && !res.destroyed;
    const send = (jobId: string, event: WorkJobEvent) => {
      if (writable()) res.write(`event: job\ndata: ${JSON.stringify({ jobId, event })}\n\n`);
    };
    const ping = setInterval(() => {
      if (writable()) res.write(': ping\n\n');
    }, PING_INTERVAL_MS);
    // Replay and subscribe in the same tick so no event falls between them.
    for (const job of listWorkJobs(issueKey)) {
      if (!FINISHED.has(job.state)) for (const e of job.events) send(job.id, e);
    }
    const unsubscribe = subscribeIssue(issueKey, send);
    res.on('close', () => {
      clearInterval(ping);
      unsubscribe();
    });
  });

  app.get<{ Params: { id: string } }>('/api/work-jobs/:id/stream', (req, reply) => {
    const job = getWorkJob(req.params.id);
    if (!job) {
      reply.code(404).send({ code: 'NOT_FOUND', message: `No work job ${req.params.id}` });
      return;
    }

    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      // hijack() bypasses @fastify/cors.
      'Access-Control-Allow-Origin': 'http://localhost:5173',
    });
    res.flushHeaders();
    const writable = () => !res.writableEnded && !res.destroyed;
    const send = (e: WorkJobEvent) => {
      if (writable()) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    };
    const ping = setInterval(() => {
      if (writable()) res.write(': ping\n\n');
    }, PING_INTERVAL_MS);
    let unsubscribe = () => {};
    const end = () => {
      clearInterval(ping);
      unsubscribe();
      if (writable()) res.end();
    };
    // A disconnect only drops this viewer; the job keeps running.
    res.on('close', () => {
      clearInterval(ping);
      unsubscribe();
    });

    // Replay and subscribe in the same tick so no event falls between them.
    for (const e of job.events) send(e);
    if (FINISHED.has(job.state)) {
      end();
      return;
    }
    unsubscribe = subscribe(job.id, (e) => {
      send(e);
      if (e.type === 'state' && FINISHED.has(e.state)) end();
    });
  });
}
