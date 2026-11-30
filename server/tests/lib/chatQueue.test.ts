import { describe, it, expect } from 'vitest';
import { createChatQueue, type ChatJob } from '../../src/lib/chatQueue.js';

function deferred() {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('chatQueue', () => {
  it('with concurrency 1, runs one job at a time in FIFO order', async () => {
    const q = createChatQueue(1);
    const log: string[] = [];
    const gate = deferred();
    const mk = (key: string, wait?: Promise<void>): ChatJob => ({
      key,
      run: async () => { log.push(`start ${key}`); await wait; log.push(`end ${key}`); },
    });
    const a = q.enqueue(mk('a/b#1', gate.promise));
    const b = q.enqueue(mk('a/b#2'));
    await tick();
    expect(log).toEqual(['start a/b#1']);
    gate.resolve();
    await Promise.all([a.done, b.done]);
    expect(log).toEqual(['start a/b#1', 'end a/b#1', 'start a/b#2', 'end a/b#2']);
    expect(q.size).toBe(0);
  });

  it('enqueue reports position', async () => {
    const q = createChatQueue(1);
    const gate = deferred();
    const first = q.enqueue({ key: 'a/b#1', run: () => gate.promise });
    const second = q.enqueue({ key: 'a/b#2', run: async () => {} });
    expect(first.position).toBe(0);
    expect(second.position).toBe(1);
    expect(q.size).toBe(2);
    gate.resolve();
    await Promise.all([first.done, second.done]);
  });

  it('abort(key) on running job fires its signal and starts next', async () => {
    const q = createChatQueue(1);
    const log: string[] = [];
    const first = q.enqueue({
      key: 'a/b#1',
      run: (signal) => new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => { log.push('aborted 1'); resolve(); });
      }),
    });
    const second = q.enqueue({ key: 'a/b#2', run: async () => { log.push('ran 2'); } });
    await tick();
    expect(q.abort('a/b#1')).toBe(true);
    await Promise.all([first.done, second.done]);
    expect(log).toEqual(['aborted 1', 'ran 2']);
  });

  it('abort(key) on queued job removes it and its done rejects with ABORTED', async () => {
    const q = createChatQueue(1);
    const gate = deferred();
    const first = q.enqueue({ key: 'a/b#1', run: () => gate.promise });
    let ran = false;
    const second = q.enqueue({ key: 'a/b#2', run: async () => { ran = true; } });
    const rejection = expect(second.done).rejects.toMatchObject({ code: 'ABORTED' });
    expect(q.abort('a/b#2')).toBe(true);
    await rejection;
    expect(q.abort('a/b#2')).toBe(false);
    gate.resolve();
    await first.done;
    expect(ran).toBe(false);
    expect(q.size).toBe(0);
  });

  it('a job that throws does not stall the queue', async () => {
    const q = createChatQueue(1);
    const first = q.enqueue({ key: 'a/b#1', run: async () => { throw new Error('boom'); } });
    const second = q.enqueue({ key: 'a/b#2', run: async () => {} });
    await expect(first.done).rejects.toThrow('boom');
    await expect(second.done).resolves.toBeUndefined();
  });

  it('abortAll aborts running and clears queued', async () => {
    const q = createChatQueue(1);
    let signal: AbortSignal | undefined;
    const first = q.enqueue({
      key: 'a/b#1',
      run: (s) => new Promise<void>((resolve) => {
        signal = s;
        s.addEventListener('abort', () => resolve());
      }),
    });
    const second = q.enqueue({ key: 'a/b#2', run: async () => {} });
    const third = q.enqueue({ key: 'a/b#3', run: async () => {} });
    const r2 = expect(second.done).rejects.toMatchObject({ code: 'ABORTED' });
    const r3 = expect(third.done).rejects.toMatchObject({ code: 'ABORTED' });
    await tick();
    q.abortAll();
    expect(signal?.aborted).toBe(true);
    await Promise.all([first.done, r2, r3]);
    expect(q.size).toBe(0);
  });

  it('runs up to 2 different PRs at once by default and queues the rest', async () => {
    const q = createChatQueue();
    const gates = [deferred(), deferred(), deferred()];
    const started: number[] = [];
    const jobs = gates.map((g, i) => q.enqueue({ key: `a/b#${i}`, run: async () => { started.push(i); await g.promise; } }));
    await tick();
    expect(started).toEqual([0, 1]);
    expect(jobs.map((j) => j.position)).toEqual([0, 0, 1]);
    gates[1].resolve();
    await jobs[1].done;
    await tick();
    expect(started).toEqual([0, 1, 2]);
    gates.forEach((g) => g.resolve());
    await Promise.all(jobs.map((j) => j.done));
    expect(q.size).toBe(0);
  });

  it('never runs two turns for the same PR together, but lets other PRs pass it', async () => {
    const q = createChatQueue();
    const gate = deferred();
    const log: string[] = [];
    const first = q.enqueue({ key: 'a/b#1', run: async () => { log.push('start 1a'); await gate.promise; log.push('end 1a'); } });
    const again = q.enqueue({ key: 'a/b#1', run: async () => { log.push('start 1b'); } });
    const other = q.enqueue({ key: 'a/b#2', run: async () => { log.push('start 2'); } });
    expect(again.position).toBe(1);
    expect(other.position).toBe(0);
    await other.done;
    expect(log).toEqual(['start 1a', 'start 2']);
    gate.resolve();
    await Promise.all([first.done, again.done]);
    expect(log).toEqual(['start 1a', 'start 2', 'end 1a', 'start 1b']);
  });
});
