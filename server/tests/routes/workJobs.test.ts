import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../src/lib/ghExec.js', () => {
  const ghExec = vi.fn();
  class GhCliError extends Error {
    override readonly name = 'GhCliError';
    constructor(public code: string, message: string, public stderr: string, public stdout?: string) {
      super(message);
    }
  }
  return { ghExec, GhCliError };
});
vi.mock('../../src/lib/gitExec.js', () => {
  const gitExec = vi.fn();
  class GitCliError extends Error {
    override readonly name = 'GitCliError';
    constructor(public code: string, message: string, public stderr: string) {
      super(message);
    }
  }
  return { gitExec, GitCliError };
});
vi.mock('../../src/lib/claudeStream.js', () => ({ claudeStream: vi.fn() }));

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../../src/index.js';
import { ghExec } from '../../src/lib/ghExec.js';
import { gitExec } from '../../src/lib/gitExec.js';
import { claudeStream, type ClaudeStreamOptions } from '../../src/lib/claudeStream.js';
import { __resetWorkJobs, getWorkJob, type WorkJob } from '../../src/lib/workJobs.js';
import { __resetTrackersCaches } from '../../src/routes/trackers.js';
import { deleteDraft, getDraft, saveDraft } from '../../src/lib/issueDrafts.js';

const mockedGh = ghExec as unknown as ReturnType<typeof vi.fn>;
const mockedGit = gitExec as unknown as ReturnType<typeof vi.fn>;
const mockedStream = claudeStream as unknown as ReturnType<typeof vi.fn>;

const NBSP = ' ';
const ISSUE_BODY = [
  '## Tracker',
  '',
  '**Status: 100% complete — 1 of 1 PR cells merged.**',
  '',
  '| Row | Plan | Server PR |',
  '| --- | --- | --- |',
  '| A0 | Earlier work | #3 ✅ merged |',
  '| A1 | Build the registry | |',
].join('\n');
const CELL = { tableIndex: 0, rowIndex: 1, columnIndex: 2 };

let repoPath: string;
let app: FastifyInstance;
let liveBody: string | null;
let patches: string[];

function routeGh() {
  mockedGh.mockImplementation(async (args: string[], opts?: { input?: string }) => {
    const cmd = args.join(' ');
    if (cmd === 'api repos/o/r/issues/42') return JSON.stringify({ title: '[Issues 2] Work jobs', body: liveBody });
    if (cmd === 'api -X PATCH repos/o/r/issues/42 -F body=@-') {
      patches.push(opts?.input ?? '');
      return '{}';
    }
    if (args[0] === 'api' && args[1] === 'graphql') {
      const data: Record<string, unknown> = {};
      for (const m of args[3].matchAll(/r(\d+): repository\(owner: "([^"]+)", name: "([^"]+)"\) \{ p\d+: pullRequest\(number: (\d+)\)/g)) {
        const merged = m[4] === '3';
        data[`r${m[1]}`] = { [`p${m[1]}`]: {
          state: merged ? 'MERGED' : 'OPEN', isDraft: !merged, merged, title: 't', url: `https://github.com/${m[2]}/${m[3]}/pull/${m[4]}`,
        } };
      }
      return JSON.stringify({ data });
    }
    throw new Error(`unexpected gh call: ${cmd}`);
  });
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

const prResult = (url: string) => ({ sessionId: 's', text: `Done.\nPR_URL: ${url}`, costUsd: null });

async function startJob(payload: Record<string, unknown> = {}): Promise<WorkJob> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/issues/o/r/42/work',
    payload: {
      cell: CELL,
      rowLabel: 'A1',
      rowText: '| A1 | Build the registry | |',
      repo: { owner: 'o', repo: 'r' },
      repoPath,
      ...payload,
    },
  });
  expect(res.statusCode).toBe(200);
  return getWorkJob((res.json() as { job: WorkJob }).job.id)!;
}

async function settle(job: WorkJob) {
  await vi.waitFor(() => expect(['done', 'failed', 'aborted']).toContain(job.state));
}

/** Opens the SSE stream on a listening server; `text` accumulates everything received. */
function openStream(id: string, path = `/api/work-jobs/${id}/stream`) {
  const { port } = app.server.address() as AddressInfo;
  const state = { text: '', status: 0, ended: false };
  const req = request({ host: '127.0.0.1', port, method: 'GET', path }, (res) => {
    state.status = res.statusCode ?? 0;
    res.on('data', (c: Buffer) => { state.text += c.toString(); });
    res.on('end', () => { state.ended = true; });
  });
  req.on('error', () => { /* destroyed on purpose */ });
  req.end();
  return { state, close: () => req.destroy() };
}

beforeEach(async () => {
  repoPath = mkdtempSync(join(tmpdir(), 'workjobs-route-repo-'));
  mkdirSync(join(repoPath, '.git'));
  liveBody = ISSUE_BODY;
  patches = [];
  mockedGh.mockReset();
  mockedGit.mockReset();
  mockedStream.mockReset();
  routeGh();
  mockedGit.mockImplementation(async (args: string[]) => (args[0] === 'symbolic-ref' ? 'refs/remotes/origin/main\n' : ''));
  mockedStream.mockResolvedValue(prResult('https://github.com/o/r/pull/5'));
  __resetWorkJobs();
  __resetTrackersCaches();
  app = await buildServer();
});

afterEach(async () => {
  await app.close();
  __resetWorkJobs();
  deleteDraft({ owner: 'o', repo: 'r', number: 42 });
  rmSync(repoPath, { recursive: true, force: true });
});

describe('POST /api/issues/:o/:r/:n/work', () => {
  it('passes the issue title and body fetched from GitHub to claude', async () => {
    const job = await startJob();
    await settle(job);
    const prompt = mockedStream.mock.calls[0][0] as string;
    expect(prompt).toContain('"[Issues 2] Work jobs"');
    expect(prompt).toContain('| A0 | Earlier work | #3 ✅ merged |');
  });

  it('writes back into the body re-fetched right before writing, with a recomputed status line', async () => {
    const gate = deferred<unknown>();
    mockedStream.mockImplementation(() => gate.promise);
    const job = await startJob();
    await vi.waitFor(() => expect(mockedStream).toHaveBeenCalled());
    liveBody = `${ISSUE_BODY}\n\nEdited on GitHub meanwhile.`;
    gate.resolve(prResult('https://github.com/o/r/pull/5'));
    await settle(job);

    expect(job.state).toBe('done');
    expect(job.events.filter((e) => e.type === 'state').map((e) => (e as { state: string }).state))
      .toEqual(['queued', 'running', 'writing', 'done']);
    expect(patches).toEqual([[
      '## Tracker',
      '',
      '**Status: 50% complete — 1 of 2 PR cells merged.**',
      '',
      '| Row | Plan | Server PR |',
      '| --- | --- | --- |',
      '| A0 | Earlier work | #3 ✅ merged |',
      `| A1 | Build the registry | #5${NBSP}📝 |`,
      '',
      'Edited on GitHub meanwhile.',
    ].join('\n')]);
  });

  it('writes a cross-repo PR as owner/repo#N', async () => {
    mockedStream.mockResolvedValue(prResult('https://github.com/acme/web/pull/77'));
    const job = await startJob({ repo: { owner: 'acme', repo: 'web' } });
    await settle(job);
    expect(job.state).toBe('done');
    expect(patches).toHaveLength(1);
    expect(patches[0]).toContain(`| A1 | Build the registry | acme/web#77${NBSP}📝 |`);
    expect(patches[0]).toContain('**Status: 50% complete — 1 of 2 PR cells merged.**');
  });

  it('fails naming the PR URL when the cell was filled on GitHub before write-back', async () => {
    const gate = deferred<unknown>();
    mockedStream.mockImplementation(() => gate.promise);
    const job = await startJob();
    await vi.waitFor(() => expect(mockedStream).toHaveBeenCalled());
    liveBody = ISSUE_BODY.replace('| A1 | Build the registry | |', '| A1 | Build the registry | #9 🟡 open |');
    gate.resolve(prResult('https://github.com/o/r/pull/5'));
    await settle(job);
    expect(job.state).toBe('failed');
    expect(job.prUrl).toBe('https://github.com/o/r/pull/5');
    expect(job.error).toContain('https://github.com/o/r/pull/5');
    expect(job.error).toContain('already filled');
    expect(patches).toEqual([]);
  });

  it('treats a null issue body as empty instead of the text "null"', async () => {
    const gate = deferred<unknown>();
    mockedStream.mockImplementation(() => gate.promise);
    const job = await startJob();
    await vi.waitFor(() => expect(mockedStream).toHaveBeenCalled());
    liveBody = null;
    gate.resolve(prResult('https://github.com/o/r/pull/5'));
    await settle(job);
    expect(job.state).toBe('failed');
    expect(job.error).toBe('Could not write https://github.com/o/r/pull/5 into o/r#42: row "A1" is no longer in the tracker table');
    expect(mockedGh.mock.calls.filter((c) => (c[0] as string[]).join(' ') === 'api repos/o/r/issues/42')).toHaveLength(2);
    expect(patches).toEqual([]);
  });

  it('returns 409 JOB_EXISTS for a second start on the same cell while the first job runs', async () => {
    const gate = deferred<unknown>();
    mockedStream.mockImplementation(() => gate.promise);
    const job = await startJob();
    const again = await app.inject({
      method: 'POST',
      url: '/api/issues/o/r/42/work',
      payload: { cell: CELL, rowLabel: 'A1', rowText: 'x', repo: { owner: 'o', repo: 'r' }, repoPath },
    });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ code: 'JOB_EXISTS' });
    gate.resolve(prResult('https://github.com/o/r/pull/5'));
    await settle(job);
    expect(mockedStream).toHaveBeenCalledTimes(1);
  });

  it('returns 409 CELL_MISMATCH when the Markdown row label or cell does not match the request', async () => {
    const post = (payload: Record<string, unknown>) => app.inject({
      method: 'POST',
      url: '/api/issues/o/r/42/work',
      payload: { cell: CELL, rowLabel: 'A1', rowText: 'x', repo: { owner: 'o', repo: 'r' }, repoPath, ...payload },
    });
    const wrongLabel = await post({ rowLabel: 'A2' });
    expect(wrongLabel.statusCode).toBe(409);
    expect(wrongLabel.json()).toMatchObject({ code: 'CELL_MISMATCH', message: expect.stringContaining('"A1"') });

    const filled = await post({ cell: { tableIndex: 0, rowIndex: 0, columnIndex: 2 }, rowLabel: 'A0' });
    expect(filled.statusCode).toBe(409);
    expect(filled.json()).toMatchObject({ code: 'CELL_MISMATCH', message: expect.stringContaining('already filled') });

    const missing = await post({ cell: { tableIndex: 0, rowIndex: 7, columnIndex: 2 } });
    expect(missing.statusCode).toBe(409);
    expect(missing.json()).toMatchObject({ code: 'CELL_MISMATCH' });
    expect(mockedStream).not.toHaveBeenCalled();
  });

  it('matches a Markdown-formatted row label against the rendered label', async () => {
    liveBody = ISSUE_BODY.replace('| A1 | Build the registry | |', '| **[`A1`](https://example.com/a1)** | Build the registry | |');
    const job = await startJob({ rowLabel: ' A1 ' });
    expect(job.rowLabel).toBe('A1');
    await settle(job);
    expect(job.state).toBe('done');
  });

  it('writes back into the row found by label when a row was inserted above it during the run', async () => {
    const gate = deferred<unknown>();
    mockedStream.mockImplementation(() => gate.promise);
    const job = await startJob();
    await vi.waitFor(() => expect(mockedStream).toHaveBeenCalled());
    liveBody = ISSUE_BODY.replace('| A1 | Build the registry | |', '| A0b | Inserted | |\n| A1 | Build the registry | |');
    gate.resolve(prResult('https://github.com/o/r/pull/5'));
    await settle(job);
    expect(job.state).toBe('done');
    expect(patches).toHaveLength(1);
    expect(patches[0]).toContain('| A0b | Inserted | |');
    expect(patches[0]).toContain(`| A1 | Build the registry | #5${NBSP}📝 |`);
    expect(job.cell).toEqual({ tableIndex: 0, rowIndex: 2, columnIndex: 2 });
  });

  it('fails with the PR URL when the row label is gone at write-back', async () => {
    const gate = deferred<unknown>();
    mockedStream.mockImplementation(() => gate.promise);
    const job = await startJob();
    await vi.waitFor(() => expect(mockedStream).toHaveBeenCalled());
    liveBody = ISSUE_BODY.replace('| A1 | Build the registry | |', '| B1 | Renamed | |');
    gate.resolve(prResult('https://github.com/o/r/pull/5'));
    await settle(job);
    expect(job.state).toBe('failed');
    expect(job.prUrl).toBe('https://github.com/o/r/pull/5');
    expect(job.error).toBe('Could not write https://github.com/o/r/pull/5 into o/r#42: row "A1" is no longer in the tracker table');
    expect(patches).toEqual([]);
  });

  it('serializes write-backs on one issue so two jobs finishing together both land', async () => {
    liveBody = `${ISSUE_BODY}\n| A2 | Build the client | |`;
    mockedGh.mockImplementation(async (args: string[], opts?: { input?: string }) => {
      const cmd = args.join(' ');
      // A slow fetch widens the window in which unserialized write-backs would interleave.
      if (cmd === 'api repos/o/r/issues/42') {
        const snapshot = liveBody;
        await new Promise((r) => setTimeout(r, 10));
        return JSON.stringify({ title: '[Issues 2] Work jobs', body: snapshot });
      }
      if (cmd === 'api -X PATCH repos/o/r/issues/42 -F body=@-') {
        patches.push(opts?.input ?? '');
        liveBody = opts?.input ?? '';
        return '{}';
      }
      if (args[0] === 'api' && args[1] === 'graphql') return JSON.stringify({ data: {} });
      throw new Error(`unexpected gh call: ${cmd}`);
    });
    const gates = [deferred<unknown>(), deferred<unknown>()];
    let n = 0;
    mockedStream.mockImplementation(() => gates[n++].promise);
    const a = await startJob();
    const b = await startJob({ cell: { tableIndex: 0, rowIndex: 2, columnIndex: 2 }, rowLabel: 'A2' });
    await vi.waitFor(() => expect(mockedStream).toHaveBeenCalledTimes(2));
    gates[0].resolve(prResult('https://github.com/o/r/pull/5'));
    gates[1].resolve(prResult('https://github.com/o/r/pull/6'));
    await settle(a);
    await settle(b);
    expect([a.state, b.state]).toEqual(['done', 'done']);
    expect(patches).toHaveLength(2);
    expect(patches[1]).toContain(`| A1 | Build the registry | #5${NBSP}📝 |`);
    expect(patches[1]).toContain(`| A2 | Build the client | #6${NBSP}📝 |`);
  });

  it('with a local draft, starts from the draft and writes the PR into the draft, not GitHub', async () => {
    const ref = { owner: 'o', repo: 'r', number: 42 };
    const draftBody = ISSUE_BODY.replace('Build the registry', 'Build the registry (edited locally)');
    saveDraft(ref, draftBody, { body: ISSUE_BODY, updatedAt: null });
    const job = await startJob();
    await settle(job);

    expect(job.state).toBe('done');
    expect(mockedStream.mock.calls[0][0] as string).toContain('(edited locally)');
    expect(patches).toEqual([]);
    const draft = getDraft(ref)!;
    expect(draft.body).toContain(`| A1 | Build the registry (edited locally) | #5${NBSP}📝 |`);
    expect(draft.body).toContain('**Status: 50% complete — 1 of 2 PR cells merged.**');
    expect(draft.baseBody).toBe(ISSUE_BODY);
  });

  it('with a local draft, checks the cell against the draft at start', async () => {
    saveDraft({ owner: 'o', repo: 'r', number: 42 }, ISSUE_BODY.replace('| A1 | Build the registry | |', '| A1 | Build the registry | #9 🟡 |'), { body: ISSUE_BODY, updatedAt: null });
    const res = await app.inject({
      method: 'POST',
      url: '/api/issues/o/r/42/work',
      payload: { cell: CELL, rowLabel: 'A1', rowText: '| A1 | Build the registry | |', repo: { owner: 'o', repo: 'r' }, repoPath },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'CELL_MISMATCH' });
  });

  it('returns 400 NO_CHECKOUT when repoPath is not a checkout', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/issues/o/r/42/work',
      payload: { cell: CELL, rowLabel: 'A1', rowText: 'x', repo: { owner: 'o', repo: 'r' }, repoPath: join(repoPath, 'nope') },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'NO_CHECKOUT' });
  });

  it('rejects notes that are not a string or too long', async () => {
    const base = { cell: CELL, rowLabel: 'A1', rowText: 'x', repo: { owner: 'o', repo: 'r' }, repoPath };
    for (const notes of [42, 'x'.repeat(4001)]) {
      const res = await app.inject({ method: 'POST', url: '/api/issues/o/r/42/work', payload: { ...base, notes } });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'BAD_PARAMS' });
    }
  });

  it('returns 400 BAD_PARAMS for a malformed body', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/issues/o/r/42/work', payload: { cell: { tableIndex: 0 } } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'BAD_PARAMS' });
    expect(mockedGh).not.toHaveBeenCalled();
  });
});

describe('work job list / stop', () => {
  it('lists jobs for an issue without their events', async () => {
    const job = await startJob();
    await settle(job);
    const res = await app.inject({ method: 'GET', url: `/api/work-jobs?issue=${encodeURIComponent('o/r#42')}` });
    const { jobs } = res.json() as { jobs: Array<Record<string, unknown>> };
    expect(jobs.map((j) => j.id)).toEqual([job.id]);
    expect(jobs[0]).not.toHaveProperty('events');
    expect(jobs[0]).toMatchObject({ state: 'done', prUrl: 'https://github.com/o/r/pull/5', rowLabel: 'A1' });
    expect(jobs[0].prompt).toBe(mockedStream.mock.calls[0][0]);
    const other = await app.inject({ method: 'GET', url: `/api/work-jobs?issue=${encodeURIComponent('o/r#7')}` });
    expect(other.json()).toEqual({ jobs: [] });
  });

  it('DELETE aborts a running job', async () => {
    mockedStream.mockImplementation((_p: string, opts: ClaudeStreamOptions) => new Promise((_res, rej) => {
      opts.signal?.addEventListener('abort', () => rej(new Error('aborted')));
    }));
    const job = await startJob();
    await vi.waitFor(() => expect(mockedStream).toHaveBeenCalled());
    expect((await app.inject({ method: 'DELETE', url: `/api/work-jobs/${job.id}` })).json()).toEqual({ aborted: true });
    await settle(job);
    expect(job.state).toBe('aborted');
    expect((await app.inject({ method: 'DELETE', url: `/api/work-jobs/${job.id}` })).json()).toEqual({ aborted: false });
  });

  it('dismiss forgets failed/aborted jobs but never running ones', async () => {
    mockedStream.mockImplementation((_p: string, opts: ClaudeStreamOptions) => new Promise((_res, rej) => {
      opts.signal?.addEventListener('abort', () => rej(new Error('aborted')));
    }));
    const stale = await startJob();
    await vi.waitFor(() => expect(mockedStream).toHaveBeenCalled());
    await app.inject({ method: 'DELETE', url: `/api/work-jobs/${stale.id}` });
    await settle(stale);
    const running = await startJob();
    await vi.waitFor(() => expect(mockedStream).toHaveBeenCalledTimes(2));

    const res = await app.inject({ method: 'POST', url: '/api/work-jobs/dismiss', payload: { ids: [stale.id, running.id, 'nope'] } });
    expect(res.json()).toEqual({ dismissed: [stale.id] });
    const listed = (await app.inject({ method: 'GET', url: '/api/work-jobs' })).json().jobs.map((j: { id: string }) => j.id);
    expect(listed).toEqual([running.id]);
    expect((await app.inject({ method: 'POST', url: '/api/work-jobs/dismiss', payload: { ids: 'x' } })).statusCode).toBe(400);
  });
});

describe('GET /api/work-jobs/stream?issue=', () => {
  it('replays unfinished jobs, then streams every job on the issue (including new ones) tagged by job id', async () => {
    const gates = [deferred<unknown>(), deferred<unknown>()];
    const emits: Array<(e: unknown) => void> = [];
    mockedStream.mockImplementation((_p: string, opts: ClaudeStreamOptions) => {
      emits.push(opts.onEvent as (e: unknown) => void);
      return gates[emits.length - 1].promise;
    });
    liveBody = ISSUE_BODY.replace('| A1 | Build the registry | |', '| A1 | Build the registry | |\n| B1 | Other | |');
    await app.listen({ port: 0, host: '127.0.0.1' });
    const first = await startJob();
    await vi.waitFor(() => expect(emits).toHaveLength(1));
    emits[0]({ type: 'delta', text: 'early' });

    const s = openStream('', `/api/work-jobs/stream?issue=${encodeURIComponent('O/R#42')}`);
    await vi.waitFor(() => expect(s.state.text).toContain(`{"jobId":"${first.id}","event":{"type":"delta","text":"early"}}`));
    expect(s.state.text).toContain('event: job\n');

    const second = await startJob({ cell: { tableIndex: 0, rowIndex: 2, columnIndex: 2 }, rowLabel: 'B1', rowText: '| B1 | Other | |' });
    await vi.waitFor(() => expect(s.state.text).toContain(`{"jobId":"${second.id}","event":{"type":"state","state":"queued"}}`));

    gates[0].resolve(prResult('https://github.com/o/r/pull/5'));
    await vi.waitFor(() => expect(s.state.text).toContain(`{"jobId":"${first.id}","event":{"type":"state","state":"done"}}`));
    expect(s.state.ended).toBe(false);
    s.close();
    gates[1].resolve(prResult('https://github.com/o/r/pull/6'));
    await settle(second);
  });

  it('requires the issue', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/work-jobs/stream' })).statusCode).toBe(400);
  });
});

describe('GET /api/work-jobs/:id/stream', () => {
  it('404s for an unknown job', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/work-jobs/nope/stream' });
    expect(res.statusCode).toBe(404);
  });

  it('replays a finished job and ends', async () => {
    const job = await startJob();
    await settle(job);
    const res = await app.inject({ method: 'GET', url: `/api/work-jobs/${job.id}/stream` });
    expect(res.headers['content-type']).toBe('text/event-stream');
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(res.body).toContain('event: pr\ndata: {"type":"pr","url":"https://github.com/o/r/pull/5"');
    expect(res.body.trimEnd().endsWith('event: state\ndata: {"type":"state","state":"done"}')).toBe(true);
  });

  it('disconnecting leaves the job running; reconnecting replays earlier deltas, then streams live to the end', async () => {
    const gate = deferred<unknown>();
    let emit!: (e: unknown) => void;
    let signal: AbortSignal | undefined;
    mockedStream.mockImplementation((_p: string, opts: ClaudeStreamOptions) => {
      emit = opts.onEvent as (e: unknown) => void;
      signal = opts.signal;
      return gate.promise;
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const job = await startJob();
    await vi.waitFor(() => expect(mockedStream).toHaveBeenCalled());

    const first = openStream(job.id);
    await vi.waitFor(() => expect(first.state.text).toContain('"state":"running"'));
    emit({ type: 'delta', text: 'hello ' });
    await vi.waitFor(() => expect(first.state.text).toContain('"text":"hello "'));
    first.close();
    await new Promise((r) => setTimeout(r, 20));
    expect(job.state).toBe('running');
    expect(signal?.aborted).toBe(false);

    emit({ type: 'delta', text: 'world' });
    const second = openStream(job.id);
    await vi.waitFor(() => expect(second.state.text).toContain('"text":"world"'));
    expect(second.state.status).toBe(200);
    expect(second.state.text).toContain('event: delta\ndata: {"type":"delta","text":"hello "}');

    emit({ type: 'tool', name: 'Bash', summary: 'ls' });
    await vi.waitFor(() => expect(second.state.text).toContain('"summary":"ls"'));
    gate.resolve(prResult('https://github.com/o/r/pull/5'));
    await vi.waitFor(() => expect(second.state.ended).toBe(true));
    expect(job.state).toBe('done');
    expect(second.state.text).toContain('"state":"done"');
  });
});

describe('POST /api/issues/:o/:r/:n/tracker-sync', () => {
  const STALE = ISSUE_BODY
    .replace('**Status: 100% complete — 1 of 1 PR cells merged.**', '**Status: 0% complete — 0 of 2 PR cells merged.**')
    .replace('#3 ✅ merged', '#3 📝 draft')
    .replace('| A1 | Build the registry | |', `| A1 | Build the registry | #7${NBSP}✅ |`);
  const sync = () => app.inject({ method: 'POST', url: '/api/issues/o/r/42/tracker-sync' });

  it('rewrites stale PR markers and the status line on GitHub', async () => {
    liveBody = STALE;
    const res = await sync();
    expect(res.json()).toEqual({ changed: true, target: 'github' });
    expect(patches).toHaveLength(1);
    expect(patches[0]).toContain('| A0 | Earlier work | #3 ✅ merged |');
    expect(patches[0]).toContain(`| A1 | Build the registry | #7${NBSP}📝 |`);
    expect(patches[0]).toContain('**Status: 50% complete — 1 of 2 PR cells merged.**');
  });

  it('does not write when every marker is already current', async () => {
    const res = await sync();
    expect(res.json()).toEqual({ changed: false, target: 'github' });
    expect(patches).toEqual([]);
  });

  it('with a local draft, syncs the draft and leaves GitHub alone', async () => {
    const ref = { owner: 'o', repo: 'r', number: 42 };
    saveDraft(ref, STALE, { body: ISSUE_BODY, updatedAt: null });
    const res = await sync();
    expect(res.json()).toEqual({ changed: true, target: 'draft' });
    expect(patches).toEqual([]);
    expect(getDraft(ref)!.body).toContain('| A0 | Earlier work | #3 ✅ merged |');
  });
});
