import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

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

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitExec } from '../../src/lib/gitExec.js';
import { claudeStream } from '../../src/lib/claudeStream.js';
import { ClaudeCliError } from '../../src/lib/claudeExec.js';
import {
  __listenerCount,
  __resetWorkJobs,
  abortAllWorkJobs,
  abortWorkJob,
  enableWorkJobPersistence,
  findActiveWorkJob,
  getWorkJob,
  listWorkJobs,
  removeStaleWorktreeDirs,
  setAfterPrHook,
  startWorkJob,
  subscribe,
  type WorkJob,
  type WorkJobEvent,
} from '../../src/lib/workJobs.js';

const mockedGit = gitExec as unknown as ReturnType<typeof vi.fn>;
const mockedStream = claudeStream as unknown as ReturnType<typeof vi.fn>;

const ISSUE_BODY = [
  '## Tracker',
  '',
  '| Row | Plan | Server PR |',
  '| --- | --- | --- |',
  '| A1 | Build the registry | |',
].join('\n');

let repoPath: string;

function input(overrides: Partial<Parameters<typeof startWorkJob>[0]> = {}) {
  return {
    issue: { owner: 'o', repo: 'r', number: 42 },
    cell: { tableIndex: 0, rowIndex: 0, columnIndex: 2 },
    rowLabel: 'A1',
    rowText: '| A1 | Build the registry | |',
    repo: { owner: 'o', repo: 'r' },
    repoPath,
    issueTitle: '[Issues 2] Work jobs',
    issueBody: ISSUE_BODY,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const tick = () => new Promise((r) => setTimeout(r, 0));
async function settle(job: WorkJob) {
  for (let i = 0; i < 50 && !['done', 'failed', 'aborted'].includes(job.state); i++) await tick();
}
const gitCalls = () => mockedGit.mock.calls.map((c) => (c[0] as string[]).join(' '));

beforeEach(() => {
  repoPath = mkdtempSync(join(tmpdir(), 'workjobs-repo-'));
  mkdirSync(join(repoPath, '.git'));
  mockedGit.mockReset();
  mockedStream.mockReset();
  mockedGit.mockImplementation(async (args: string[]) =>
    args[0] === 'symbolic-ref' ? 'refs/remotes/origin/main\n' : '');
  mockedStream.mockResolvedValue({ sessionId: 's', text: 'Done.\nPR_URL: https://github.com/o/r/pull/5', costUsd: null });
});

afterEach(() => {
  __resetWorkJobs();
  vi.useRealTimers();
  rmSync(repoPath, { recursive: true, force: true });
});

describe('workJobs', () => {
  it('throws NO_CHECKOUT synchronously when the repo path is not a checkout', () => {
    expect(() => startWorkJob(input({ repoPath: join(repoPath, 'missing') }))).toThrow('NO_CHECKOUT');
    expect(listWorkJobs()).toEqual([]);
  });

  it('runs at most three jobs at once; the fourth stays queued', async () => {
    const gates = [deferred<unknown>(), deferred<unknown>(), deferred<unknown>(), deferred<unknown>()];
    let n = 0;
    mockedStream.mockImplementation(() => gates[n++].promise);
    const jobs = [1, 2, 3, 4].map((i) => startWorkJob(input({ rowLabel: `A${i}` })));
    for (let i = 0; i < 10; i++) await tick();
    expect(jobs.map((j) => j.state)).toEqual(['running', 'running', 'running', 'queued']);
    expect(mockedStream).toHaveBeenCalledTimes(3);

    gates[0].resolve({ sessionId: 's', text: 'PR_URL: https://github.com/o/r/pull/1', costUsd: null });
    await settle(jobs[0]);
    for (let i = 0; i < 10; i++) await tick();
    expect(jobs[3].state).toBe('running');
    for (const [i, g] of gates.slice(1).entries()) g.resolve({ sessionId: 's', text: `PR_URL: https://github.com/o/r/pull/${i + 2}`, costUsd: null });
    for (const j of jobs.slice(1)) await settle(j);
    expect(jobs.map((j) => j.state)).toEqual(['done', 'done', 'done', 'done']);
  });

  it('creates the worktree, runs claude there, and turns the last PR_URL line into a pr event', async () => {
    const job = startWorkJob(input());
    await settle(job);

    expect(job.state).toBe('done');
    expect(job.prUrl).toBe('https://github.com/o/r/pull/5');
    expect(job.events).toContainEqual({ type: 'pr', url: 'https://github.com/o/r/pull/5', ref: { owner: 'o', repo: 'r', number: 5 } });
    expect(job.events.filter((e) => e.type === 'state').map((e) => (e as { state: string }).state))
      .toEqual(['queued', 'running', 'done']);

    const worktree = join(tmpdir(), `connor-review-work-${job.id}`);
    const calls = gitCalls();
    expect(calls[0]).toBe('symbolic-ref refs/remotes/origin/HEAD');
    const baseRef = `refs/connor-review/work/${job.id}`;
    expect(calls[1]).toBe(`fetch --no-prune --refmap= origin +refs/heads/main:${baseRef}`);
    expect(calls[2]).toBe('worktree prune');
    expect(mockedGit.mock.calls[2][1]).toEqual({ cwd: repoPath });
    expect(calls[3]).toMatch(new RegExp(`^worktree add -b issues2/42-a1-[0-9a-f]{6} ${worktree} ${baseRef}$`));
    expect(calls.at(-2)).toBe(`worktree remove --force ${worktree}`);
    expect(calls.at(-1)).toBe(`update-ref -d ${baseRef}`);
    expect(mockedGit.mock.calls[0][1]).toEqual({ cwd: repoPath });

    const [prompt, opts] = mockedStream.mock.calls[0];
    expect(opts).toMatchObject({
      session: { mode: 'new' },
      cwd: worktree,
      model: 'claude-opus-5-5',
      allowedTools: ['Read', 'Edit', 'Write', 'Bash', 'Glob', 'Grep'],
      permissionMode: 'bypassPermissions',
      timeoutMs: 3_600_000,
      processGroup: true,
      killGraceMs: 1000,
    });
    expect(prompt).toContain(ISSUE_BODY);
    expect(prompt).toContain('tracker issue o/r#42 ');
    expect(prompt).toContain('| A1 | Build the registry | |');
    expect(prompt).toContain('"Server PR"');
    expect(prompt).toContain('git push -u origin HEAD');
    expect(prompt).toContain('gh pr create --draft');
    expect(prompt).toContain('Part of #42');
    expect(prompt).toContain('PR_URL: <url>');
  });

  it('adds the user\'s notes to the prompt only when given', async () => {
    mockedStream.mockResolvedValue({ sessionId: 's', text: 'PR_URL: https://github.com/o/r/pull/5', costUsd: null });
    await settle(startWorkJob(input({ notes: 'Keep it to the mutation; skip the spec refactor.' })));
    const withNotes = mockedStream.mock.calls[0][0] as string;
    expect(withNotes).toContain('<user_notes>\nKeep it to the mutation; skip the spec refactor.\n</user_notes>');
    expect(withNotes.indexOf('</row>')).toBeLessThan(withNotes.indexOf('<user_notes>'));

    __resetWorkJobs();
    await settle(startWorkJob(input()));
    expect(mockedStream.mock.calls[1][0] as string).not.toContain('<user_notes>');
  });

  it("puts the issue title's own bracket tag into the PR title command, and none when the title has no tag", async () => {
    mockedStream.mockResolvedValue({ sessionId: 's', text: 'PR_URL: https://github.com/o/r/pull/5', costUsd: null });
    const tagged = startWorkJob(input({ issueTitle: '[CLEANUP] Remove declarations' }));
    await settle(tagged);
    const taggedPrompt = mockedStream.mock.calls[0][0] as string;
    expect(taggedPrompt).toContain('gh pr create --draft --title "[CLEANUP] A1 <scope>"');
    expect(taggedPrompt).not.toContain('Issues 2');

    __resetWorkJobs();
    const untagged = startWorkJob(input({ issueTitle: 'Remove declarations' }));
    await settle(untagged);
    const untaggedPrompt = mockedStream.mock.calls[1][0] as string;
    expect(untaggedPrompt).toContain('gh pr create --draft --title "A1 <scope>"');
    expect(untaggedPrompt).not.toMatch(/--title "\[/);
  });

  it('names the issue by its own ref and cross-references it when the work repo differs', async () => {
    mockedStream.mockResolvedValue({ sessionId: 's', text: 'PR_URL: https://github.com/acme/web/pull/7', costUsd: null });
    const job = startWorkJob(input({ repo: { owner: 'acme', repo: 'web' } }));
    await settle(job);
    const prompt = mockedStream.mock.calls[0][0] as string;
    expect(prompt).toContain('tracker issue o/r#42 ');
    expect(prompt).not.toContain('acme/web#42');
    expect(prompt).toContain('Part of o/r#42');
    expect(prompt).not.toContain('Part of #42');
    expect(job.state).toBe('done');
  });

  it('fails keeping the URL when PR_URL points at a repo other than the job repo', async () => {
    mockedStream.mockResolvedValue({ sessionId: 's', text: 'PR_URL: https://github.com/evil/fork/pull/3', costUsd: null });
    const hook = vi.fn(async () => {});
    setAfterPrHook(hook);
    const job = startWorkJob(input());
    await settle(job);
    expect(job.state).toBe('failed');
    expect(job.error).toBe('PR_URL points to evil/fork, expected o/r (https://github.com/evil/fork/pull/3)');
    expect(job.prUrl).toBeUndefined();
    expect(hook).not.toHaveBeenCalled();
  });

  it('accepts a PR_URL whose repo differs from the job repo only in case', async () => {
    mockedStream.mockResolvedValue({ sessionId: 's', text: 'PR_URL: https://github.com/O/R/pull/3', costUsd: null });
    const job = startWorkJob(input());
    await settle(job);
    expect(job.state).toBe('done');
    expect(job.prUrl).toBe('https://github.com/O/R/pull/3');
  });

  it('uses the last PR_URL line when there are several', async () => {
    mockedStream.mockResolvedValue({
      sessionId: 's',
      text: 'PR_URL: https://github.com/o/r/pull/1\nretrying\nPR_URL: https://github.com/o/r/pull/9\n',
      costUsd: null,
    });
    const job = startWorkJob(input());
    await settle(job);
    expect(job.prUrl).toBe('https://github.com/o/r/pull/9');
  });

  it("fails with Claude's closing words when the result has no PR_URL line", async () => {
    mockedStream.mockResolvedValue({ sessionId: 's', text: 'Blocked: the commit hook needs bundler.\nPR_URL: none — blocked', costUsd: null });
    const job = startWorkJob(input());
    await settle(job);
    expect(job.state).toBe('failed');
    const message = 'Claude finished without opening a PR. Its last words:\nBlocked: the commit hook needs bundler.\nPR_URL: none — blocked';
    expect(job.error).toBe(message);
    expect(job.events).toContainEqual({ type: 'error', message });
    expect(gitCalls().at(-2)).toMatch(/^worktree remove --force /);
  });

  it('fails with the git error when setup fails, without trying to remove a worktree it never made', async () => {
    mockedGit.mockImplementation(async (args: string[]) => {
      if (args[0] === 'fetch') throw new Error('git fetch origin failed: offline');
      return args[0] === 'symbolic-ref' ? 'refs/remotes/origin/main\n' : '';
    });
    const job = startWorkJob(input());
    await settle(job);
    expect(job.state).toBe('failed');
    expect(job.error).toBe('git fetch origin failed: offline');
    expect(gitCalls()).toEqual(['symbolic-ref refs/remotes/origin/HEAD', `fetch --no-prune --refmap= origin +refs/heads/main:refs/connor-review/work/${job.id}`]);
    expect(mockedStream).not.toHaveBeenCalled();
  });

  it('abort during the run ends aborted and removes the worktree', async () => {
    mockedStream.mockImplementation((_p: string, opts: { signal: AbortSignal }) => new Promise((_res, rej) => {
      opts.signal.addEventListener('abort', () => rej(new ClaudeCliError('ABORTED', 'claude -p aborted', '')));
    }));
    const job = startWorkJob(input());
    for (let i = 0; i < 10; i++) await tick();
    expect(job.state).toBe('running');

    expect(abortWorkJob(job.id)).toBe(true);
    await settle(job);
    expect(job.state).toBe('aborted');
    expect(job.error).toBeUndefined();
    expect(gitCalls().at(-2)).toBe(`worktree remove --force ${join(tmpdir(), `connor-review-work-${job.id}`)}`);
    expect(abortWorkJob(job.id)).toBe(false);
  });

  it('abort while queued ends aborted without running', async () => {
    const gate = deferred<unknown>();
    mockedStream.mockImplementation(() => gate.promise);
    startWorkJob(input());
    startWorkJob(input());
    startWorkJob(input());
    const fourth = startWorkJob(input());
    expect(abortWorkJob(fourth.id)).toBe(true);
    await settle(fourth);
    expect(fourth.state).toBe('aborted');
    expect(fourth.events.filter((e) => e.type === 'state').map((e) => (e as { state: string }).state))
      .toEqual(['queued', 'aborted']);
  });

  it('subscribers get live events only (no replay) and can unsubscribe', async () => {
    const gate = deferred<unknown>();
    let emit!: (e: unknown) => void;
    mockedStream.mockImplementation((_p: string, opts: { onEvent: (e: unknown) => void }) => {
      emit = opts.onEvent;
      return gate.promise;
    });
    const job = startWorkJob(input());
    for (let i = 0; i < 10; i++) await tick();

    const seen: WorkJobEvent[] = [];
    const unsubscribe = subscribe(job.id, (e) => seen.push(e));
    expect(seen).toEqual([]);
    emit({ type: 'delta', text: 'hi' });
    emit({ type: 'tool', name: 'Bash', summary: 'ls' });
    expect(seen).toEqual([{ type: 'delta', text: 'hi' }, { type: 'tool', name: 'Bash', summary: 'ls' }]);
    unsubscribe();
    emit({ type: 'delta', text: 'later' });
    expect(seen).toHaveLength(2);
    expect(job.events).toContainEqual({ type: 'delta', text: 'later' });
    gate.resolve({ sessionId: 's', text: 'PR_URL: https://github.com/o/r/pull/5', costUsd: null });
    await settle(job);
  });

  it('caps stored events at 2,000, keeping the newest', async () => {
    mockedStream.mockImplementation(async (_p: string, opts: { onEvent: (e: unknown) => void }) => {
      for (let i = 0; i < 2500; i++) opts.onEvent({ type: 'delta', text: String(i) });
      return { sessionId: 's', text: 'PR_URL: https://github.com/o/r/pull/5', costUsd: null };
    });
    const job = startWorkJob(input());
    await settle(job);
    expect(job.events).toHaveLength(2000);
    expect(job.events.at(-1)).toEqual({ type: 'state', state: 'done' });
  });

  it('lists jobs by issue key and looks them up by id', async () => {
    const a = startWorkJob(input());
    const b = startWorkJob(input({ issue: { owner: 'o', repo: 'r', number: 7 } }));
    expect(listWorkJobs().map((j) => j.id)).toEqual([a.id, b.id]);
    expect(listWorkJobs('o/r#7').map((j) => j.id)).toEqual([b.id]);
    expect(listWorkJobs('O/R#7').map((j) => j.id)).toEqual([b.id]);
    expect(findActiveWorkJob({ owner: 'O', repo: 'r', number: 42 }, input().cell)?.id).toBe(a.id);
    expect(findActiveWorkJob({ owner: 'o', repo: 'r', number: 42 }, { ...input().cell, rowIndex: 3 })).toBeUndefined();
    expect(getWorkJob(a.id)).toBe(a);
    expect(getWorkJob('nope')).toBeUndefined();
    await settle(a);
    await settle(b);
  });

  it('prunes finished jobs older than 24h when listing or starting', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const old = startWorkJob(input());
    await settle(old);
    vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000 + 1);
    expect(listWorkJobs()).toEqual([]);
    expect(getWorkJob(old.id)).toBeUndefined();
  });

  it('runs the afterPr hook in a writing state between the pr event and done', async () => {
    const states: string[] = [];
    setAfterPrHook(async (job, pr) => {
      states.push(job.state);
      expect(pr).toEqual({ url: 'https://github.com/o/r/pull/5', ref: { owner: 'o', repo: 'r', number: 5 } });
    });
    const job = startWorkJob(input());
    await settle(job);
    expect(states).toEqual(['writing']);
    expect(job.events.filter((e) => e.type === 'state').map((e) => (e as { state: string }).state))
      .toEqual(['queued', 'running', 'writing', 'done']);
  });
  it('a throwing subscriber cannot break the job or starve other subscribers', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const job = startWorkJob(input());
    subscribe(job.id, () => { throw new Error('socket gone'); });
    const seen: WorkJobEvent[] = [];
    subscribe(job.id, (e) => seen.push(e));
    await settle(job);
    expect(job.state).toBe('done');
    expect(job.error).toBeUndefined();
    expect(seen.at(-1)).toEqual({ type: 'state', state: 'done' });
    expect(warn).toHaveBeenCalledWith('[work-jobs] listener threw:', 'socket gone');
    warn.mockRestore();
  });

  it('releases listeners once the job reaches a terminal state', async () => {
    const job = startWorkJob(input());
    subscribe(job.id, () => {});
    expect(__listenerCount(job.id)).toBe(1);
    await settle(job);
    expect(job.state).toBe('done');
    expect(__listenerCount(job.id)).toBe(0);
    subscribe(job.id, () => {});
    expect(__listenerCount(job.id)).toBe(0);
  });

  it('records the PR even when an abort lands after claude has already returned it', async () => {
    let id = '';
    mockedStream.mockImplementation(async () => {
      abortWorkJob(id);
      return { sessionId: 's', text: 'PR_URL: https://github.com/o/r/pull/5', costUsd: null };
    });
    const hook = vi.fn(async () => {});
    setAfterPrHook(hook);
    const job = startWorkJob(input());
    id = job.id;
    await settle(job);
    expect(job.state).toBe('aborted');
    expect(job.prUrl).toBe('https://github.com/o/r/pull/5');
    expect(job.events).toContainEqual({ type: 'pr', url: 'https://github.com/o/r/pull/5', ref: { owner: 'o', repo: 'r', number: 5 } });
    expect(hook).not.toHaveBeenCalled();
  });
  it('abortAllWorkJobs aborts running and queued jobs, fires the claude signal, and waits for cleanup', async () => {
    const signals: AbortSignal[] = [];
    mockedStream.mockImplementation((_p: string, opts: { signal: AbortSignal }) => new Promise((_res, rej) => {
      signals.push(opts.signal);
      opts.signal.addEventListener('abort', () => rej(new ClaudeCliError('ABORTED', 'claude -p aborted', '')));
    }));
    const jobs = [1, 2, 3, 4].map((i) => startWorkJob(input({ rowLabel: `A${i}` })));
    await vi.waitFor(() => expect(signals).toHaveLength(3));

    await abortAllWorkJobs();
    expect(signals.every((sig) => sig.aborted)).toBe(true);
    expect(jobs.slice(0, 3).map((j) => j.state)).toEqual(['aborted', 'aborted', 'aborted']);
    // Cleanup ran before abortAllWorkJobs resolved.
    expect(gitCalls().filter((c) => c.startsWith('worktree remove --force'))).toHaveLength(3);
    await settle(jobs[3]);
    expect(jobs[3].state).toBe('aborted');
    expect(mockedStream).toHaveBeenCalledTimes(3);
  });

  it('removeStaleWorktreeDirs deletes leftover connor-review-work-* dirs but keeps live jobs and other dirs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'workjobs-tmp-'));
    const gate = deferred<unknown>();
    mockedStream.mockImplementation(() => gate.promise);
    const live = startWorkJob(input());
    for (const name of ['connor-review-work-stale-1', `connor-review-work-${live.id}`, 'something-else']) {
      mkdirSync(join(dir, name));
      writeFileSync(join(dir, name, 'f'), 'x');
    }
    removeStaleWorktreeDirs(dir);
    expect(existsSync(join(dir, 'connor-review-work-stale-1'))).toBe(false);
    expect(existsSync(join(dir, `connor-review-work-${live.id}`))).toBe(true);
    expect(existsSync(join(dir, 'something-else'))).toBe(true);
    gate.resolve({ sessionId: 's', text: 'PR_URL: https://github.com/o/r/pull/5', costUsd: null });
    await settle(live);
    rmSync(dir, { recursive: true, force: true });
  });

  it('persists jobs to disk and reloads them, marking ones that were running as lost', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'workjobs-saved-'));
    enableWorkJobPersistence(dir);
    const done = startWorkJob(input());
    await settle(done);
    expect(JSON.parse(readFileSync(join(dir, `${done.id}.json`), 'utf8')).job).toMatchObject({ state: 'done', prUrl: 'https://github.com/o/r/pull/5' });

    __resetWorkJobs();
    const interrupted = { ...done, id: 'was-running', state: 'running', prUrl: undefined };
    writeFileSync(join(dir, 'was-running.json'), JSON.stringify({ job: interrupted }));
    writeFileSync(join(dir, 'garbage.json'), '{not json');
    enableWorkJobPersistence(dir);

    expect(getWorkJob(done.id)).toMatchObject({ state: 'done', prompt: done.prompt });
    expect(getWorkJob('was-running')).toMatchObject({ state: 'failed', error: expect.stringMatching(/^Lost/) });
    expect(JSON.parse(readFileSync(join(dir, 'was-running.json'), 'utf8')).job.state).toBe('failed');
    rmSync(dir, { recursive: true, force: true });
  });
});
