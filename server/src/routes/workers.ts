import type { FastifyInstance } from 'fastify';
import { chatQueue } from '../lib/chatQueue.js';
import { readSessionCostBefore, readSessionTurns, type SessionTurn } from '../lib/claudeSessionLog.js';
import { abortWorkJob, getWorkJob, workQueueStats } from '../lib/workJobs.js';
import { getWorkerDetail, listWorkers, stopWorker, workerProcessName, type WorkerDetail, type WorkerInfo } from '../lib/workers.js';

type QueueName = 'chat' | 'work';

/**
 * Raw per-process snapshot served at `/api/workers/local`. The work runner is
 * restarted by hand, so keep this shape additive: the hub derives everything
 * the tab shows from it, and hub changes reload on save.
 */
export interface LocalSnapshot {
  api: 1;
  process: string;
  running: WorkerInfo[];
  recent: WorkerInfo[];
  queues: Array<{
    name: QueueName;
    running: number;
    waiting: number;
    concurrency: number;
    active: Array<{ key: string; startedAt: number; label: string }>;
  }>;
}

/** A queue slot holding no claude process: setting up (fetch, worktree, installs) or finishing (write-back) around it. */
export interface PreparingSlot {
  id: string;
  process: string;
  kind: string;
  label: string;
  phase: 'setting up' | 'finishing';
  startedAt: number;
}

/** `costUsd` is the CLI's figure, which for a resumed session is the whole session's running total. */
export type RecentWorker = WorkerInfo & { turnCostUsd: number | null };

export interface WorkersResponse {
  running: WorkerInfo[];
  preparing: PreparingSlot[];
  recent: RecentWorker[];
  queues: Array<{ name: string; running: number; waiting: number; concurrency: number }>;
  /** null when this server runs work jobs in-process. */
  runnerReachable: boolean | null;
}

export interface WorkerDetailResponse extends WorkerDetail {
  /** Turns sent earlier in a resumed session; null when the session file can't be found. */
  earlierTurns: SessionTurn[] | null;
}

async function withEarlierTurns(d: WorkerDetail): Promise<WorkerDetailResponse> {
  const s = d.worker.session;
  if (s?.mode !== 'resume') return { ...d, earlierTurns: [] };
  const turns = await readSessionTurns(s.id);
  return { ...d, earlierTurns: turns && turns.filter((t) => t.at < d.worker.startedAt) };
}

const turnCosts = new Map<string, number | null>();
const MAX_TURN_COSTS = 500;

async function turnCost(w: WorkerInfo): Promise<number | null> {
  if (w.costUsd == null) return null;
  if (w.session?.mode !== 'resume') return w.costUsd;
  if (turnCosts.has(w.id)) return turnCosts.get(w.id)!;
  const before = await readSessionCostBefore(w.session.id, w.startedAt);
  const cost = before == null ? null : Math.max(0, w.costUsd - before);
  if (turnCosts.size >= MAX_TURN_COSTS) turnCosts.delete(turnCosts.keys().next().value!);
  turnCosts.set(w.id, cost);
  return cost;
}

const withTurnCosts = async (r: Omit<WorkersResponse, 'recent'> & { recent: WorkerInfo[] }): Promise<WorkersResponse> => ({
  ...r,
  recent: await Promise.all(r.recent.map(async (w) => ({ ...w, turnCostUsd: await turnCost(w) }))),
});

const RUNNER_TIMEOUT_MS = 1500;
const SLOT_SEP = '~';

function slotLabel(queue: QueueName, key: string): string {
  if (queue === 'chat') return key.replace(/^issue:/, '');
  const job = getWorkJob(key);
  return job ? `${job.issue.owner}/${job.issue.repo}#${job.issue.number} · ${job.rowLabel}` : key;
}

function localSnapshot(queues: QueueName[]): LocalSnapshot {
  return {
    api: 1,
    process: workerProcessName(),
    ...listWorkers(),
    queues: queues.map((name) => {
      const stats = name === 'chat' ? chatQueue.stats() : workQueueStats();
      return { name, ...stats, active: stats.active.map((a) => ({ ...a, label: slotLabel(name, a.key) })) };
    }),
  };
}

function stopLocal(id: string): boolean {
  const [, queue, ...rest] = id.split(SLOT_SEP);
  if (!rest.length) return stopWorker(id);
  const key = rest.join(SLOT_SEP);
  return queue === 'work' ? abortWorkJob(key) : chatQueue.abort(key);
}

function preparingSlots(snap: LocalSnapshot): PreparingSlot[] {
  const spawned = new Set(snap.running.map((w) => w.queueKey));
  return snap.queues.flatMap((q) => q.active
    .filter((a) => !spawned.has(a.key))
    .map((a) => ({
      id: [snap.process, q.name, a.key].join(SLOT_SEP),
      process: snap.process,
      kind: q.name === 'work' ? 'Work job' : a.key.startsWith('issue:') ? 'Issue chat' : 'PR chat',
      label: a.label,
      phase: snap.recent.some((w) => w.queueKey === a.key && w.startedAt >= a.startedAt) ? 'finishing' as const : 'setting up' as const,
      startedAt: a.startedAt,
    })));
}

function compose(snaps: LocalSnapshot[], runnerReachable: boolean | null): Omit<WorkersResponse, 'recent'> & { recent: WorkerInfo[] } {
  const desc = <T>(f: (x: T) => number) => (a: T, b: T) => f(b) - f(a);
  return {
    running: snaps.flatMap((s) => s.running).sort(desc((w) => w.startedAt)),
    preparing: snaps.flatMap(preparingSlots).sort(desc((p) => p.startedAt)),
    recent: snaps.flatMap((s) => s.recent).sort(desc((w) => w.endedAt ?? 0)),
    queues: snaps.flatMap((s) => s.queues.map(({ active: _active, ...q }) => q)),
    runnerReachable,
  };
}

export async function registerWorkersRoutes(
  app: FastifyInstance,
  opts: { queues: QueueName[]; runnerUrl?: string },
) {
  app.get('/api/workers/local', async () => localSnapshot(opts.queues));
  app.get<{ Params: { id: string }; Querystring: { after?: string } }>('/api/workers/local/:id', async (req, reply) => {
    const detail = getWorkerDetail(req.params.id, Number(req.query.after) || 0);
    return detail ?? reply.code(404).send({ message: 'worker not found' });
  });
  app.post<{ Params: { id: string } }>('/api/workers/local/:id/stop', async (req) => ({ stopped: stopLocal(req.params.id) }));

  if (!opts.queues.includes('chat')) return;
  const { runnerUrl } = opts;
  const isRunnerId = (id: string) => !!runnerUrl && /^runner[-~]/.test(id);
  const runner = (path: string, init?: RequestInit) =>
    fetch(`${runnerUrl}${path}`, { ...init, signal: AbortSignal.timeout(RUNNER_TIMEOUT_MS) });

  app.get('/api/workers', async (): Promise<WorkersResponse> => {
    const mine = localSnapshot(opts.queues);
    if (!runnerUrl) return withTurnCosts(compose([mine], null));
    let theirs: LocalSnapshot | null = null;
    try {
      const res = await runner('/api/workers/local');
      if (res.ok) theirs = (await res.json()) as LocalSnapshot;
    } catch { /* runner down: show the hub's own workers */ }
    return withTurnCosts(compose(theirs ? [mine, theirs] : [mine], theirs !== null));
  });

  app.get<{ Params: { id: string }; Querystring: { after?: string } }>('/api/workers/:id', async (req, reply) => {
    const { id } = req.params;
    const after = Number(req.query.after) || 0;
    let detail: WorkerDetail | undefined;
    if (!isRunnerId(id)) detail = getWorkerDetail(id, after);
    else {
      const res = await runner(`/api/workers/local/${encodeURIComponent(id)}?after=${after}`);
      if (res.ok) detail = (await res.json()) as WorkerDetail;
    }
    if (!detail) return reply.code(404).send({ message: 'worker not found' });
    // Earlier turns don't change mid-run; only the first page needs them.
    return after > 0 ? { ...detail, earlierTurns: null } : withEarlierTurns(detail);
  });

  app.post<{ Params: { id: string } }>('/api/workers/:id/stop', async (req) => {
    const { id } = req.params;
    if (!isRunnerId(id)) return { stopped: stopLocal(id) };
    const res = await runner(`/api/workers/local/${encodeURIComponent(id)}/stop`, { method: 'POST' });
    return (await res.json()) as { stopped: boolean };
  });
}
