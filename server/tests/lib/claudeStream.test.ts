import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import * as childProcess from 'node:child_process';
import { claudeStream, type ClaudeStreamEvent } from '../../src/lib/claudeStream.js';
import { getWorkerDetail, listWorkers, resetWorkersForTests, stopWorker } from '../../src/lib/workers.js';

vi.mock('node:child_process', () => {
  const spawn = vi.fn();
  return { spawn };
});

const ID = '11111111-2222-3333-4444-555555555555';

interface FakeChild extends EventEmitter {
  stdout: PassThrough;
  stderr: PassThrough;
  stdin: PassThrough;
  kill: ReturnType<typeof vi.fn>;
  stdinData: { value: string };
}

function mockChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.stdinData = { value: '' };
  child.stdin.on('data', (b: Buffer) => { child.stdinData.value += b.toString(); });
  child.kill = vi.fn();
  (childProcess.spawn as unknown as ReturnType<typeof vi.fn>).mockReturnValue(child);
  return child;
}

const line = (o: unknown) => JSON.stringify(o) + '\n';
const delta = (text: string) => line({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
const result = (extra: Record<string, unknown> = {}) =>
  line({ type: 'result', subtype: 'success', is_error: false, result: 'Hello', session_id: ID, total_cost_usd: 0.01, ...extra });

const flush = () => new Promise((r) => setImmediate(r));

function baseOpts(onEvent: (e: ClaudeStreamEvent) => void = () => {}) {
  return { session: { mode: 'new' as const, id: ID }, onEvent };
}

beforeEach(() => {
  (childProcess.spawn as unknown as ReturnType<typeof vi.fn>).mockReset();
  resetWorkersForTests();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('claudeStream', () => {
  it('passes --session-id for new and --resume for resume', async () => {
    const child = mockChild();
    const opts = {
      ...baseOpts(),
      cwd: '/work/acme',
      model: 'claude-sonnet-5',
      allowedTools: ['Read', 'Grep', 'Glob', 'Bash'],
      permissionMode: 'bypassPermissions' as const,
    };
    const p = claudeStream('hi there', opts);
    child.stdout.write(result());
    child.emit('close', 0, null);
    await p;
    let call = (childProcess.spawn as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(call[0]).toBe('claude');
    const args = call[1] as string[];
    expect(args[0]).toBe('-p');
    const pair = (flag: string, val: string) => {
      const i = args.indexOf(flag);
      return i >= 0 && args[i + 1] === val;
    };
    expect(pair('--session-id', ID)).toBe(true);
    expect(args).not.toContain('--resume');
    expect(pair('--output-format', 'stream-json')).toBe(true);
    expect(args).toContain('--verbose');
    expect(args).toContain('--include-partial-messages');
    expect(pair('--model', 'claude-sonnet-5')).toBe(true);
    expect(pair('--allowedTools', 'Read,Grep,Glob,Bash')).toBe(true);
    expect(pair('--permission-mode', 'bypassPermissions')).toBe(true);
    expect(call[2]).toMatchObject({ cwd: '/work/acme' });
    expect(child.stdinData.value).toBe('hi there');

    const child2 = mockChild();
    const p2 = claudeStream('again', { ...baseOpts(), session: { mode: 'resume', id: ID } });
    child2.stdout.write(result());
    child2.emit('close', 0, null);
    await p2;
    call = (childProcess.spawn as unknown as ReturnType<typeof vi.fn>).mock.calls[1];
    const args2 = call[1] as string[];
    expect(args2[args2.indexOf('--resume') + 1]).toBe(ID);
    expect(args2).not.toContain('--session-id');
    // Optional flags are omitted when not provided.
    expect(args2).not.toContain('--model');
    expect(args2).not.toContain('--allowedTools');
    expect(args2).not.toContain('--permission-mode');
  });

  it('adds --append-system-prompt only when systemPrompt is provided', async () => {
    const spawnMock = childProcess.spawn as unknown as ReturnType<typeof vi.fn>;
    const child = mockChild();
    const p = claudeStream('hi', { ...baseOpts(), systemPrompt: 'Be a reviewer.' });
    child.stdout.write(result());
    child.emit('close', 0, null);
    await p;
    const args = spawnMock.mock.calls[0][1] as string[];
    expect(args[args.indexOf('--append-system-prompt') + 1]).toBe('Be a reviewer.');
    expect(child.stdinData.value).toBe('hi');

    const child2 = mockChild();
    const p2 = claudeStream('hi', baseOpts());
    child2.stdout.write(result());
    child2.emit('close', 0, null);
    await p2;
    expect(spawnMock.mock.calls[1][1] as string[]).not.toContain('--append-system-prompt');
  });

  it('emits delta for each stream_event text_delta', async () => {
    const child = mockChild();
    const events: ClaudeStreamEvent[] = [];
    const p = claudeStream('hi', baseOpts((e) => events.push(e)));
    child.stdout.write(delta('Hel'));
    child.stdout.write(delta('lo'));
    child.stdout.write(result());
    child.emit('close', 0, null);
    await p;
    expect(events).toEqual([
      { type: 'delta', text: 'Hel' },
      { type: 'delta', text: 'lo' },
    ]);
  });

  it('emits tool for assistant tool_use blocks', async () => {
    const child = mockChild();
    const events: ClaudeStreamEvent[] = [];
    const p = claudeStream('hi', baseOpts((e) => events.push(e)));
    child.stdout.write(line({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'gh pr view 12' } }] } }));
    child.stdout.write(line({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'src/a.ts' } }] } }));
    child.stdout.write(line({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Grep', input: { pattern: 'foo' } }] } }));
    child.stdout.write(line({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Glob', input: {} }] } }));
    child.stdout.write(line({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'x'.repeat(300) } }] } }));
    child.stdout.write(result());
    child.emit('close', 0, null);
    await p;
    expect(events).toEqual([
      { type: 'tool', name: 'Bash', summary: 'gh pr view 12' },
      { type: 'tool', name: 'Read', summary: 'src/a.ts' },
      { type: 'tool', name: 'Grep', summary: 'foo' },
      { type: 'tool', name: 'Glob', summary: '' },
      { type: 'tool', name: 'Bash', summary: 'x'.repeat(120) },
    ]);
  });

  it('resolves with result text, session id and cost', async () => {
    const child = mockChild();
    const p = claudeStream('hi', baseOpts());
    child.stdout.write(result());
    child.emit('close', 0, null);
    await expect(p).resolves.toEqual({ sessionId: ID, text: 'Hello', costUsd: 0.01 });
  });

  it('handles a JSON line split across chunks and ignores junk lines', async () => {
    const child = mockChild();
    const events: ClaudeStreamEvent[] = [];
    const p = claudeStream('hi', baseOpts((e) => events.push(e)));
    const full = delta('Hel');
    child.stdout.write(full.slice(0, 30));
    await flush();
    child.stdout.write(full.slice(30));
    child.stdout.write('not json\n');
    child.stdout.write(line({ type: 'mystery' }));
    child.stdout.write(result());
    child.emit('close', 0, null);
    await p;
    expect(events).toEqual([{ type: 'delta', text: 'Hel' }]);
  });

  it('rejects SESSION_NOT_FOUND when the session is missing', async () => {
    const child = mockChild();
    const p = claudeStream('hi', { ...baseOpts(), session: { mode: 'resume', id: ID } });
    child.stderr.write(`No conversation found with session ID: ${ID}\n`);
    child.stdout.write(result({ is_error: true, subtype: 'error_during_execution', num_turns: 0 }));
    await flush();
    child.emit('close', 1, null);
    await expect(p).rejects.toMatchObject({ name: 'ClaudeCliError', code: 'SESSION_NOT_FOUND' });
  });

  it('rejects CLAUDE_FAILED on is_error results and on exit 0 without a result', async () => {
    const child = mockChild();
    const p = claudeStream('hi', baseOpts());
    child.stderr.write('boom');
    child.stdout.write(result({ is_error: true }));
    await flush();
    child.emit('close', 1, null);
    await expect(p).rejects.toMatchObject({ code: 'CLAUDE_FAILED' });

    const child2 = mockChild();
    const p2 = claudeStream('hi', baseOpts());
    child2.emit('close', 0, null);
    await expect(p2).rejects.toMatchObject({ code: 'CLAUDE_FAILED' });
  });

  it('rejects ABORTED and kills the child when signal aborts', async () => {
    vi.useFakeTimers();
    const child = mockChild();
    const ac = new AbortController();
    const p = claudeStream('hi', { ...baseOpts(), signal: ac.signal });
    const assertion = expect(p).rejects.toMatchObject({ code: 'ABORTED' });
    ac.abort();
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(child.kill).not.toHaveBeenCalledWith('SIGKILL');
    await vi.advanceTimersByTimeAsync(2000);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    await assertion;
  });

  it('does not SIGKILL when the child exits promptly after SIGTERM', async () => {
    vi.useFakeTimers();
    const child = mockChild();
    const ac = new AbortController();
    const p = claudeStream('hi', { ...baseOpts(), signal: ac.signal });
    const assertion = expect(p).rejects.toMatchObject({ code: 'ABORTED' });
    ac.abort();
    child.emit('close', null, 'SIGTERM');
    await vi.advanceTimersByTimeAsync(3000);
    expect(child.kill).not.toHaveBeenCalledWith('SIGKILL');
    await assertion;
  });

  it('spawns chat claude without a process group and signals only the child', async () => {
    vi.useFakeTimers();
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const child = mockChild();
    const ac = new AbortController();
    const p = claudeStream('hi', { ...baseOpts(), cwd: '/w', signal: ac.signal });
    const assertion = expect(p).rejects.toMatchObject({ code: 'ABORTED' });
    expect((childProcess.spawn as unknown as ReturnType<typeof vi.fn>).mock.calls[0][2]).toMatchObject({ cwd: '/w' });
    expect((childProcess.spawn as unknown as ReturnType<typeof vi.fn>).mock.calls[0][2]).not.toHaveProperty('detached');
    ac.abort();
    await vi.advanceTimersByTimeAsync(2000);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(kill).not.toHaveBeenCalled();
    await assertion;
    kill.mockRestore();
  });

  it('with processGroup, spawns detached and kills the whole group, escalating after killGraceMs', async () => {
    vi.useFakeTimers();
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const child = mockChild();
    (child as unknown as { pid: number }).pid = 4321;
    const ac = new AbortController();
    const p = claudeStream('hi', { ...baseOpts(), cwd: '/w', processGroup: true, killGraceMs: 1000, signal: ac.signal });
    const assertion = expect(p).rejects.toMatchObject({ code: 'ABORTED' });
    expect((childProcess.spawn as unknown as ReturnType<typeof vi.fn>).mock.calls[0][2]).toMatchObject({ cwd: '/w', detached: true });
    ac.abort();
    expect(kill).toHaveBeenCalledWith(-4321, 'SIGTERM');
    await vi.advanceTimersByTimeAsync(999);
    expect(kill).not.toHaveBeenCalledWith(-4321, 'SIGKILL');
    await vi.advanceTimersByTimeAsync(1);
    expect(kill).toHaveBeenCalledWith(-4321, 'SIGKILL');
    expect(child.kill).not.toHaveBeenCalled();
    await assertion;
    kill.mockRestore();
  });

  it('with processGroup, falls back to killing the child when the group is gone', async () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => { throw new Error('ESRCH'); });
    const child = mockChild();
    (child as unknown as { pid: number }).pid = 4321;
    const ac = new AbortController();
    const p = claudeStream('hi', { ...baseOpts(), processGroup: true, signal: ac.signal });
    const assertion = expect(p).rejects.toMatchObject({ code: 'ABORTED' });
    ac.abort();
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    child.emit('close', null, 'SIGTERM');
    await assertion;
    kill.mockRestore();
  });

  it('rejects TIMEOUT after timeoutMs using the same kill sequence', async () => {
    vi.useFakeTimers();
    const child = mockChild();
    const p = claudeStream('hi', { ...baseOpts(), timeoutMs: 1000 });
    const assertion = expect(p).rejects.toMatchObject({ code: 'TIMEOUT' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    await vi.advanceTimersByTimeAsync(2000);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    await assertion;
  });

  it('rejects CLAUDE_NOT_INSTALLED on spawn ENOENT', async () => {
    const child = mockChild();
    const p = claudeStream('hi', baseOpts());
    const err = new Error('spawn claude ENOENT') as NodeJS.ErrnoException;
    err.code = 'ENOENT';
    child.emit('error', err);
    await expect(p).rejects.toMatchObject({ name: 'ClaudeCliError', code: 'CLAUDE_NOT_INSTALLED' });
  });

  it('registers a worker while running and moves it to recent with its cost', async () => {
    const child = mockChild();
    const p = claudeStream('hi', { ...baseOpts(), cwd: '/work/acme', worker: { kind: 'PR chat', label: 'acme/app#1' } });
    const [w] = listWorkers().running;
    expect(w).toMatchObject({ kind: 'PR chat', label: 'acme/app#1', cwd: '/work/acme', status: 'running', toolCount: 0 });
    child.stdout.write(line({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } }));
    await flush();
    expect(listWorkers().running[0]).toMatchObject({ toolCount: 1, lastTool: { name: 'Bash', summary: 'ls' } });
    child.stdout.write(result());
    child.emit('close', 0, null);
    await p;
    expect(listWorkers().running).toEqual([]);
    expect(listWorkers().recent[0]).toMatchObject({ id: w.id, status: 'done', costUsd: 0.01 });
    expect(getWorkerDetail(w.id)).toMatchObject({ prompt: 'hi', output: 'Hello', events: [{ type: 'tool', name: 'Bash' }] });
  });

  it('stopWorker aborts the run and records it as aborted', async () => {
    const child = mockChild();
    const p = claudeStream('hi', baseOpts());
    const [w] = listWorkers().running;
    expect(stopWorker(w.id)).toBe(true);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    child.emit('close', null, 'SIGTERM');
    await expect(p).rejects.toMatchObject({ code: 'ABORTED' });
    expect(listWorkers().recent[0]).toMatchObject({ status: 'aborted' });
    expect(stopWorker(w.id)).toBe(false);
  });
});
