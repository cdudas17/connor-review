import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../../src/index.js';
import { resetWorkersForTests, trackWorker } from '../../src/lib/workers.js';
import { chatQueue } from '../../src/lib/chatQueue.js';

let app: FastifyInstance;

beforeEach(async () => {
  resetWorkersForTests();
  app = await buildServer('all');
});

afterEach(async () => {
  await app.close();
});

describe('workers routes', () => {
  it('lists running and finished workers with both queues', async () => {
    const a = trackWorker({ kind: 'Fix CI', label: 'acme/app#7' }, { pid: 11, cwd: '/tmp/wt', timeoutMs: 1000, stop: () => {} });
    trackWorker({ kind: 'PR chat', label: 'acme/app#8' }, { pid: 12, timeoutMs: 1000, stop: () => {} });
    a.finish('failed', { error: 'boom' });

    const res = await app.inject({ method: 'GET', url: '/api/workers' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.runnerReachable).toBeNull();
    expect(body.running.map((w: { label: string }) => w.label)).toEqual(['acme/app#8']);
    expect(body.recent[0]).toMatchObject({ label: 'acme/app#7', status: 'failed', error: 'boom' });
    expect(body.queues.map((q: { name: string }) => q.name)).toEqual(['chat', 'work']);
  });

  it('stops a running worker by id', async () => {
    let stopped = 0;
    trackWorker({ kind: 'Ask AI', label: 'acme/app#9' }, { pid: 13, timeoutMs: 1000, stop: () => { stopped++; } });
    const id = (await app.inject({ method: 'GET', url: '/api/workers' })).json().running[0].id;

    const res = await app.inject({ method: 'POST', url: `/api/workers/${id}/stop` });
    expect(res.json()).toEqual({ stopped: true });
    expect(stopped).toBe(1);
    expect((await app.inject({ method: 'POST', url: '/api/workers/hub-missing/stop' })).json()).toEqual({ stopped: false });
  });

  it('reports a chat slot with no claude process as setting up, then finishing, and stops it', async () => {
    let release!: () => void;
    const { done } = chatQueue.enqueue({ key: 'acme/app#5', run: (signal) => new Promise<void>((resolve, reject) => {
      release = resolve;
      signal.addEventListener('abort', () => reject(new Error('aborted')));
    }) });
    done.catch(() => {});
    const slot = () => (app.inject({ method: 'GET', url: '/api/workers' })).then((r) => r.json().preparing);

    expect(await slot()).toEqual([expect.objectContaining({ id: 'hub~chat~acme/app#5', kind: 'PR chat', label: 'acme/app#5', phase: 'setting up' })]);
    const w = trackWorker({ kind: 'PR chat', label: 'acme/app#5', queueKey: 'acme/app#5' }, { pid: 1, timeoutMs: 1000, stop: () => {} });
    expect(await slot()).toEqual([]);
    w.finish('done');
    expect((await slot())[0]).toMatchObject({ phase: 'finishing' });

    const res = await app.inject({ method: 'POST', url: `/api/workers/${encodeURIComponent('hub~chat~acme/app#5')}/stop` });
    expect(res.json()).toEqual({ stopped: true });
    await expect(done).rejects.toThrow('aborted');
    expect(await slot()).toEqual([]);
    release();
  });

  it('serves a worker\'s prompt and log, merging text deltas and paging by seq', async () => {
    const w = trackWorker({ kind: 'Fix CI', label: 'acme/app#3' }, { pid: 1, timeoutMs: 1000, prompt: 'Fix the build', stop: () => {} });
    w.text('Looking ');
    w.text('at CI.');
    w.tool('Bash', 'bin/rspec');
    w.text('Found it.');
    const id = (await app.inject({ method: 'GET', url: '/api/workers' })).json().running[0].id;

    const all = (await app.inject({ method: 'GET', url: `/api/workers/${id}` })).json();
    expect(all.prompt).toBe('Fix the build');
    expect(all.events).toEqual([
      expect.objectContaining({ seq: 0, type: 'text', text: 'Looking at CI.' }),
      expect.objectContaining({ seq: 1, type: 'tool', name: 'Bash', summary: 'bin/rspec' }),
      expect.objectContaining({ seq: 2, type: 'text', text: 'Found it.' }),
    ]);
    w.text(' Patching.');
    const later = (await app.inject({ method: 'GET', url: `/api/workers/${id}?after=2` })).json();
    expect(later.events).toEqual([expect.objectContaining({ seq: 2, text: 'Found it. Patching.' })]);

    w.finish('done', { output: 'Fixed.' });
    expect((await app.inject({ method: 'GET', url: `/api/workers/${id}` })).json()).toMatchObject({ output: 'Fixed.', worker: { status: 'done' } });
    expect((await app.inject({ method: 'GET', url: '/api/workers/hub-nope' })).statusCode).toBe(404);
  });

  it('serves a raw local snapshot with active queue keys', async () => {
    const body = (await app.inject({ method: 'GET', url: '/api/workers/local' })).json();
    expect(body).toMatchObject({ api: 1, process: 'hub', running: [], recent: [] });
    expect(body.queues[0]).toMatchObject({ name: 'chat', active: [] });
  });

  it('adds earlier turns from the session file for a resumed chat, plus its system prompt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'claude-config-'));
    const prev = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = dir;
    try {
      const sid = '11111111-2222-3333-4444-555555555555';
      mkdirSync(join(dir, 'projects', '-tmp-chat'), { recursive: true });
      const past = new Date(Date.now() - 60_000).toISOString();
      const lines = [
        { type: 'user', timestamp: past, message: { content: '<pr_description>Title: Example</pr_description>' } },
        { type: 'user', timestamp: past, message: { content: [{ type: 'tool_result', content: 'ok' }] } },
        { type: 'assistant', timestamp: past, message: { content: [{ type: 'text', text: 'hi' }] } },
      ];
      writeFileSync(join(dir, 'projects', '-tmp-chat', `${sid}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n'));
      trackWorker({ kind: 'PR chat', label: 'acme/app#2' }, {
        pid: 1, timeoutMs: 1000, prompt: '<reviewer_message>fix the title</reviewer_message>',
        systemPrompt: 'You are reviewing acme/app#2.', session: { id: sid, mode: 'resume' }, stop: () => {},
      });
      const id = (await app.inject({ method: 'GET', url: '/api/workers' })).json().running[0].id;
      const body = (await app.inject({ method: 'GET', url: `/api/workers/${id}` })).json();
      expect(body).toMatchObject({ prompt: '<reviewer_message>fix the title</reviewer_message>', systemPrompt: 'You are reviewing acme/app#2.' });
      expect(body.earlierTurns).toEqual([expect.objectContaining({ text: '<pr_description>Title: Example</pr_description>' })]);
      expect((await app.inject({ method: 'GET', url: `/api/workers/${id}?after=1` })).json().earlierTurns).toBeNull();
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports a resumed turn\'s own cost, not the session\'s running total', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'claude-config-'));
    const prev = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = dir;
    try {
      const sid = '22222222-2222-3333-4444-555555555555';
      mkdirSync(join(dir, 'projects', '-tmp-chat'), { recursive: true });
      const at = (ms: number) => new Date(ms).toISOString();
      const t0 = Date.now() - 60_000;
      const w = trackWorker({ kind: 'Issue chat', label: 'acme/app#4' }, { pid: 1, timeoutMs: 1000, session: { id: sid, mode: 'resume' }, stop: () => {} });
      const lines = [
        { type: 'user', timestamp: at(t0), message: { content: 'first' } },
        { type: 'cost-state', totalCostUSD: 16.45 },
        { type: 'user', timestamp: at(Date.now() + 10), message: { content: 'second' } },
        { type: 'cost-state', totalCostUSD: 16.56 },
      ];
      writeFileSync(join(dir, 'projects', '-tmp-chat', `${sid}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n'));
      w.finish('done', { costUsd: 16.56 });
      trackWorker({ kind: 'Fix CI', label: 'acme/app#5' }, { pid: 2, timeoutMs: 1000, session: { id: 'x', mode: 'new' }, stop: () => {} }).finish('done', { costUsd: 0.4 });

      const recent = (await app.inject({ method: 'GET', url: '/api/workers' })).json().recent;
      const byLabel = Object.fromEntries(recent.map((r: { label: string; turnCostUsd: number }) => [r.label, r.turnCostUsd]));
      expect(byLabel['acme/app#4']).toBeCloseTo(0.11, 5);
      expect(byLabel['acme/app#5']).toBe(0.4);
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
