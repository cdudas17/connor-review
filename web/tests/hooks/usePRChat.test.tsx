import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { server } from '../msw/server.js';
import { usePRChat, migrateLegacyChatStorage, type PRChat } from '../../src/hooks/usePRChat.js';
import type { ChatRequestBody } from '../../src/lib/chatStream.js';

const A = { owner: 'acme', repo: 'widgets', number: 1 };
const B = { owner: 'acme', repo: 'widgets', number: 2 };
const A_KEY = 'acme/widgets#1';
const STORE_KEY = 'connor-review.prChat.v1';
const CHAT_URL = '/api/pulls/:owner/:repo/:number/chat';
const DAY = 24 * 60 * 60 * 1000;
const enc = new TextEncoder();

function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function sse(frames: string[]) {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const f of frames) c.enqueue(enc.encode(f));
      c.close();
    },
  });
  return new HttpResponse(body, { headers: { 'content-type': 'text/event-stream' } });
}

/** An SSE response the test drives frame by frame. */
function controlledStream() {
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
  return {
    response: () => new HttpResponse(body, { headers: { 'content-type': 'text/event-stream' } }),
    push: (event: string, data: unknown) => ctrl.enqueue(enc.encode(frame(event, data))),
    close: () => { try { ctrl.close(); } catch { /* already closed */ } },
  };
}

/** Captures request bodies and answers each with the frames for that call index. */
function captureChat(replies: string[][]) {
  const bodies: ChatRequestBody[] = [];
  server.use(http.post(CHAT_URL, async ({ request }) => {
    bodies.push(await request.json() as ChatRequestBody);
    return sse(replies[Math.min(bodies.length - 1, replies.length - 1)]);
  }));
  return bodies;
}

const okReply = (sessionId: string, headSha: string, text: string) => [
  frame('session', { sessionId, headSha }),
  frame('delta', { text: text.slice(0, 2) }),
  frame('delta', { text: text.slice(2) }),
  frame('done', { text, costUsd: null }),
];

function setup(over: Partial<Parameters<typeof usePRChat>[0]> = {}) {
  const opts = {
    repoPathFor: (repo: string) => (repo === 'widgets' ? '/tmp/widgets' : undefined),
    isViewing: () => true,
    ...over,
  };
  return renderHook(() => usePRChat(opts));
}

function stored(): Record<string, PRChat> {
  return JSON.parse(localStorage.getItem(STORE_KEY) ?? '{}');
}

beforeEach(() => {
  localStorage.clear();
});

describe('usePRChat — asking', () => {
  it('ask appends user turn and streaming ai turn, fills body from deltas, settles on done, stores sessionId+headSha', async () => {
    const s = controlledStream();
    const bodies: ChatRequestBody[] = [];
    server.use(http.post(CHAT_URL, async ({ request }) => {
      bodies.push(await request.json() as ChatRequestBody);
      return s.response();
    }));
    const { result } = setup();
    const ctx = [{ kind: 'lines' as const, path: 'src/a.ts', endLine: 4, side: 'RIGHT' as const }];
    act(() => { result.current.ask(A, '  why?  ', ctx); });

    const optimistic = result.current.chatFor(A)!;
    expect(optimistic.turns).toHaveLength(2);
    expect(optimistic.turns[0]).toMatchObject({ role: 'user', body: 'why?', context: ctx });
    expect(optimistic.turns[1]).toMatchObject({ role: 'ai', body: '', status: 'streaming' });
    expect(optimistic.turns[0].id).not.toBe(optimistic.turns[1].id);

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toEqual({ message: 'why?', context: ctx, repoPath: '/tmp/widgets' });

    s.push('queued', { position: 1 });
    await waitFor(() => expect(result.current.chatFor(A)!.turns[1].status).toBe('queued'));
    s.push('session', { sessionId: 'sess-1', headSha: 'sha-1' });
    s.push('delta', { text: 'Bec' });
    s.push('tool', { name: 'Read', summary: 'src/a.ts' });
    s.push('delta', { text: 'ause' });
    await waitFor(() => expect(result.current.chatFor(A)!.turns[1].body).toBe('Because'));
    expect(result.current.chatFor(A)!.turns[1]).toMatchObject({ status: 'streaming', tools: [{ name: 'Read', summary: 'src/a.ts' }] });

    s.push('done', { text: 'Because.', costUsd: 0.01 });
    s.close();
    await waitFor(() => expect(result.current.chatFor(A)!.turns[1].status).toBeUndefined());
    const chat = result.current.chatFor(A)!;
    expect(chat.turns[1]).toMatchObject({ role: 'ai', body: 'Because.' });
    expect(chat.sessionId).toBe('sess-1');
    expect(chat.headSha).toBe('sha-1');
  });

  it('second ask sends sessionId, lastHeadSha and the settled transcript (minus the in-flight pair)', async () => {
    const bodies = captureChat([okReply('sess-1', 'sha-1', 'A1'), [frame('delta', { text: 'A2' }), frame('done', { text: 'A2', costUsd: null })]]);
    const { result } = setup();
    act(() => { result.current.ask(A, 'q1'); });
    await waitFor(() => expect(result.current.chatFor(A)?.turns[1].status).toBeUndefined());
    act(() => { result.current.ask(A, 'q2'); });
    await waitFor(() => expect(result.current.chatFor(A)?.turns[3].body).toBe('A2'));
    expect(bodies[1]).toEqual({
      message: 'q2',
      sessionId: 'sess-1',
      lastHeadSha: 'sha-1',
      transcript: [{ role: 'user', body: 'q1' }, { role: 'ai', body: 'A1' }],
      repoPath: '/tmp/widgets',
    });
    // No session event on the resumed turn: the stored id stays.
    expect(result.current.chatFor(A)?.sessionId).toBe('sess-1');
  });

  it('ask with no sessionId but existing turns sends transcript of settled, non-error turns', async () => {
    const now = Date.now();
    localStorage.setItem(STORE_KEY, JSON.stringify({
      [A_KEY]: {
        savedAt: now, lastReadAt: now,
        turns: [
          { id: 'u1', role: 'user', body: 'old q', ts: now - 3, migrated: true },
          { id: 'a1', role: 'ai', body: 'old a', ts: now - 2, migrated: true },
          { id: 'u2', role: 'user', body: 'failed q', ts: now - 1 },
          { id: 'a2', role: 'ai', body: '', ts: now - 1, error: 'boom' },
        ],
      },
    }));
    const bodies = captureChat([okReply('sess-9', 'sha-9', 'fresh')]);
    const { result } = setup();
    act(() => { result.current.ask(A, 'new q'); });
    await waitFor(() => expect(result.current.chatFor(A)?.turns[5].status).toBeUndefined());
    expect(bodies[0].sessionId).toBeUndefined();
    expect(bodies[0].transcript).toEqual([
      { role: 'user', body: 'old q' },
      { role: 'ai', body: 'old a' },
      { role: 'user', body: 'failed q' },
    ]);
    expect(result.current.chatFor(A)?.sessionId).toBe('sess-9');
  });

  it('session event with a different id replaces stored sessionId', async () => {
    captureChat([okReply('sess-1', 'sha-1', 'A1'), okReply('sess-2', 'sha-2', 'A2')]);
    const { result } = setup();
    act(() => { result.current.ask(A, 'q1'); });
    await waitFor(() => expect(result.current.chatFor(A)?.sessionId).toBe('sess-1'));
    await waitFor(() => expect(result.current.chatFor(A)?.turns[1].status).toBeUndefined());
    act(() => { result.current.ask(A, 'q2'); });
    await waitFor(() => expect(result.current.chatFor(A)?.turns[3].status).toBeUndefined());
    expect(result.current.chatFor(A)).toMatchObject({ sessionId: 'sess-2', headSha: 'sha-2' });
  });

  it('ignores ask while a turn for the same PR is in flight', async () => {
    const s = controlledStream();
    let calls = 0;
    server.use(http.post(CHAT_URL, () => { calls++; return s.response(); }));
    const { result } = setup();
    act(() => { result.current.ask(A, 'q1'); });
    const before = result.current.chatFor(A);
    act(() => { result.current.ask(A, 'q2'); });
    expect(result.current.chatFor(A)).toBe(before);
    s.push('done', { text: 'ok', costUsd: null });
    s.close();
    await waitFor(() => expect(result.current.chatFor(A)?.turns[1].status).toBeUndefined());
    expect(calls).toBe(1);
    expect(result.current.chatFor(A)?.turns).toHaveLength(2);
  });

  it('a stream error marks the ai turn as error; retry re-sends the last user turn', async () => {
    const bodies = captureChat([
      [frame('error', { code: 'CLAUDE_FAILED', message: 'boom' })],
      okReply('sess-1', 'sha-1', 'fine'),
    ]);
    const { result } = setup();
    const ctx = [{ kind: 'text' as const, text: 'note' }];
    act(() => { result.current.ask(A, 'q', ctx); });
    await waitFor(() => expect(result.current.chatFor(A)?.turns[1]).toMatchObject({ status: 'error', error: 'boom' }));
    expect(result.current.badgeFor(A)).toEqual({ kind: 'error' });
    act(() => { result.current.retry(A); });
    await waitFor(() => expect(result.current.chatFor(A)?.turns[1].body).toBe('fine'));
    expect(result.current.chatFor(A)?.turns).toHaveLength(2);
    expect(bodies[1]).toMatchObject({ message: 'q', context: ctx });
    expect(bodies[1].transcript).toBeUndefined();
  });

  it('retry works for an error turn with an empty error message', async () => {
    const bodies = captureChat([
      [frame('error', { code: 'CLAUDE_FAILED', message: '' })],
      okReply('sess-1', 'sha-1', 'fine'),
    ]);
    const { result } = setup();
    act(() => { result.current.ask(A, 'q'); });
    await waitFor(() => expect(result.current.chatFor(A)?.turns[1]).toMatchObject({ status: 'error', error: '' }));
    act(() => { result.current.retry(A); });
    await waitFor(() => expect(result.current.chatFor(A)?.turns[1].body).toBe('fine'));
    expect(bodies).toHaveLength(2);
  });

  it('a non-2xx response marks the ai turn as error with the server message', async () => {
    server.use(http.post(CHAT_URL, () => HttpResponse.json({ code: 'BAD_PARAMS', message: 'nope' }, { status: 400 })));
    const { result } = setup();
    act(() => { result.current.ask(A, 'q'); });
    await waitFor(() => expect(result.current.chatFor(A)?.turns[1]).toMatchObject({ status: 'error', error: 'nope' }));
  });
});

describe('usePRChat — badges and away replies', () => {
  it('reply for PR A while viewing PR B lands in A only and badgeFor(A) is unread', async () => {
    captureChat([okReply('sess-1', 'sha-1', 'hello')]);
    const isViewing = vi.fn((t: { number: number }) => t.number === B.number);
    const onReplyWhileAway = vi.fn();
    const { result } = setup({ isViewing, onReplyWhileAway });
    act(() => { result.current.ask(A, 'q'); });
    await waitFor(() => expect(result.current.chatFor(A)?.turns[1].status).toBeUndefined());
    expect(result.current.chatFor(B)).toBeNull();
    expect(isViewing).toHaveBeenCalledWith(A);
    expect(onReplyWhileAway).toHaveBeenCalledTimes(1);
    expect(onReplyWhileAway).toHaveBeenCalledWith(A);
    expect(result.current.badgeFor(A)).toEqual({ kind: 'unread' });
    expect(result.current.badgeFor(B)).toBeNull();
    act(() => { result.current.markRead(A); });
    expect(result.current.badgeFor(A)).toEqual({ kind: 'success' });
  });

  it('a reply while viewing is read immediately and does not call onReplyWhileAway', async () => {
    captureChat([okReply('sess-1', 'sha-1', 'hello')]);
    const onReplyWhileAway = vi.fn();
    const { result } = setup({ isViewing: () => true, onReplyWhileAway });
    act(() => { result.current.ask(A, 'q'); });
    await waitFor(() => expect(result.current.chatFor(A)?.turns[1].status).toBeUndefined());
    expect(onReplyWhileAway).not.toHaveBeenCalled();
    expect(result.current.badgeFor(A)).toEqual({ kind: 'success' });
  });

  it('badge priority loading > error > unread > success; null when no chat', async () => {
    const now = Date.now();
    localStorage.setItem(STORE_KEY, JSON.stringify({
      [A_KEY]: {
        savedAt: now, lastReadAt: now - 10,
        turns: [
          { id: 'u1', role: 'user', body: 'q', ts: now - 20 },
          { id: 'a1', role: 'ai', body: 'unread answer', ts: now },
        ],
      },
      'acme/widgets#3': {
        savedAt: now, lastReadAt: now,
        turns: [
          { id: 'u1', role: 'user', body: 'q', ts: now - 20 },
          { id: 'a1', role: 'ai', body: 'read answer', ts: now - 5 },
        ],
      },
      'acme/widgets#4': {
        savedAt: now, lastReadAt: 0,
        turns: [
          { id: 'u1', role: 'user', body: 'q', ts: now - 20 },
          { id: 'a1', role: 'ai', body: '', ts: now, error: 'boom' },
        ],
      },
    }));
    const s = controlledStream();
    server.use(http.post(CHAT_URL, () => s.response()));
    const { result } = setup();
    expect(result.current.badgeFor(B)).toBeNull();
    expect(result.current.badgeFor(A)).toEqual({ kind: 'unread' });
    expect(result.current.badgeFor({ ...A, number: 3 })).toEqual({ kind: 'success' });
    expect(result.current.badgeFor({ ...A, number: 4 })).toEqual({ kind: 'error' });
    act(() => { result.current.ask({ ...A, number: 4 }, 'again'); });
    expect(result.current.badgeFor({ ...A, number: 4 })).toEqual({ kind: 'loading' });
    act(() => { result.current.stop({ ...A, number: 4 }); });
    s.close();
  });

  it('markRead is a no-op when nothing is unread: same chat object, nothing persisted', () => {
    const now = Date.now();
    localStorage.setItem(STORE_KEY, JSON.stringify({
      [A_KEY]: {
        savedAt: now, lastReadAt: now,
        turns: [
          { id: 'u1', role: 'user', body: 'q', ts: now - 20 },
          { id: 'a1', role: 'ai', body: 'read answer', ts: now - 5 },
        ],
      },
    }));
    const { result } = setup();
    const before = result.current.chatFor(A);
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    try {
      act(() => { result.current.markRead(A); });
      act(() => { result.current.markRead(B); });
      expect(result.current.chatFor(A)).toBe(before);
      expect(result.current.chatFor(B)).toBeNull();
      expect(setItem).not.toHaveBeenCalled();
    } finally {
      setItem.mockRestore();
    }
  });

  it('stop aborts and marks turn error "Stopped"', async () => {
    const s = controlledStream();
    const cancels: string[] = [];
    server.use(
      http.post(CHAT_URL, () => s.response()),
      http.delete(CHAT_URL, ({ params }) => { cancels.push(`${params.owner}/${params.repo}#${params.number}`); return HttpResponse.json({ aborted: true }); }),
    );
    const { result } = setup();
    act(() => { result.current.ask(A, 'q'); });
    s.push('delta', { text: 'partial' });
    await waitFor(() => expect(result.current.chatFor(A)?.turns[1].body).toBe('partial'));
    act(() => { result.current.stop(A); });
    expect(result.current.chatFor(A)?.turns[1]).toMatchObject({ status: 'error', error: 'Stopped', body: 'partial' });
    // Late frames after abort are ignored.
    try { s.push('delta', { text: ' more' }); } catch { /* stream cancelled */ }
    s.close();
    await waitFor(() => expect(cancels).toEqual([A_KEY]));
    expect(result.current.chatFor(A)?.turns[1].body).toBe('partial');
    expect(result.current.badgeFor(A)).toEqual({ kind: 'error' });
  });

  it('clear removes entry and calls cancelChat', async () => {
    const s = controlledStream();
    const cancels: string[] = [];
    server.use(
      http.post(CHAT_URL, () => s.response()),
      http.delete(CHAT_URL, ({ params }) => { cancels.push(`${params.owner}/${params.repo}#${params.number}`); return HttpResponse.json({ aborted: true }); }),
    );
    const { result } = setup();
    act(() => { result.current.ask(A, 'q'); });
    s.push('session', { sessionId: 'sess-1', headSha: 'sha-1' });
    await waitFor(() => expect(result.current.chatFor(A)?.sessionId).toBe('sess-1'));
    act(() => { result.current.clear(A); });
    expect(result.current.chatFor(A)).toBeNull();
    expect(result.current.badgeFor(A)).toBeNull();
    s.close();
    await waitFor(() => expect(cancels).toEqual([A_KEY]));
    expect(stored()[A_KEY]).toBeUndefined();
  });

  it('clearAllForPR removes the entry like clear', async () => {
    captureChat([okReply('sess-1', 'sha-1', 'hi')]);
    const cancels: string[] = [];
    server.use(http.delete(CHAT_URL, () => { cancels.push('x'); return HttpResponse.json({ aborted: false }); }));
    const { result } = setup();
    act(() => { result.current.ask(A, 'q'); });
    await waitFor(() => expect(result.current.chatFor(A)?.turns[1].status).toBeUndefined());
    act(() => { result.current.clearAllForPR(A); });
    expect(result.current.chatFor(A)).toBeNull();
    await waitFor(() => expect(cancels).toHaveLength(1));
  });
});

describe('usePRChat — persistence', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('persisted state strips status, and a turn persisted mid-stream loads as error "Interrupted — retry"', async () => {
    const s = controlledStream();
    server.use(http.post(CHAT_URL, () => s.response()));
    const first = setup();
    act(() => { first.result.current.ask(A, 'q'); });
    s.push('session', { sessionId: 'sess-1', headSha: 'sha-1' });
    s.push('delta', { text: 'half an ans' });
    await waitFor(() => expect(stored()[A_KEY]?.turns[1]?.body).toBe('half an ans'), { timeout: 2500 });
    for (const t of stored()[A_KEY].turns) expect(t).not.toHaveProperty('status');
    first.unmount();
    s.close();

    const second = setup();
    const chat = second.result.current.chatFor(A)!;
    expect(chat.sessionId).toBe('sess-1');
    expect(chat.turns[1]).toMatchObject({ role: 'ai', body: 'half an ans', error: 'Interrupted — retry' });
    expect(chat.turns[1].status).toBeUndefined();
    expect(second.result.current.badgeFor(A)).toEqual({ kind: 'error' });
  });

  it('settled turns persist without status', async () => {
    captureChat([okReply('sess-1', 'sha-1', 'done!')]);
    const { result } = setup();
    act(() => { result.current.ask(A, 'q'); });
    await waitFor(() => expect(result.current.chatFor(A)?.turns[1].status).toBeUndefined());
    const chat = stored()[A_KEY];
    expect(chat).toMatchObject({ sessionId: 'sess-1', headSha: 'sha-1' });
    expect(chat.turns[1]).toEqual({ id: expect.any(String), role: 'ai', body: 'done!', ts: expect.any(Number) });
  });

  it('throttles in-progress body writes to once per 1000 ms', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const s = controlledStream();
    server.use(http.post(CHAT_URL, () => s.response()));
    const { result } = setup();
    const flush = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

    act(() => { result.current.ask(A, 'q'); });
    await flush(0);
    expect(stored()[A_KEY].turns[1].body).toBe('');

    s.push('delta', { text: 'a' });
    await flush(100);
    expect(result.current.chatFor(A)?.turns[1].body).toBe('a');
    s.push('delta', { text: 'b' });
    await flush(100);
    expect(result.current.chatFor(A)?.turns[1].body).toBe('ab');
    expect(stored()[A_KEY].turns[1].body).toBe('');

    await flush(800);
    expect(stored()[A_KEY].turns[1].body).toBe('ab');

    s.push('delta', { text: 'c' });
    await flush(100);
    expect(stored()[A_KEY].turns[1].body).toBe('ab');
    await flush(900);
    expect(stored()[A_KEY].turns[1].body).toBe('abc');

    s.push('done', { text: 'abcd', costUsd: null });
    s.close();
    await flush(10);
    expect(stored()[A_KEY].turns[1]).toMatchObject({ body: 'abcd' });
    expect(stored()[A_KEY].turns[1].error).toBeUndefined();
  });

  it('sweeps entries older than 30 days on mount', () => {
    const ancient = Date.now() - 40 * DAY;
    const recent = Date.now() - 5 * DAY;
    localStorage.setItem(STORE_KEY, JSON.stringify({
      'old/repo#1': { savedAt: ancient, lastReadAt: ancient, turns: [{ id: 'x', role: 'ai', body: 'gone', ts: ancient }] },
      'new/repo#2': { savedAt: recent, lastReadAt: recent, turns: [{ id: 'y', role: 'ai', body: 'kept', ts: recent }] },
    }));
    const { result } = setup();
    expect(result.current.chatFor({ owner: 'old', repo: 'repo', number: 1 })).toBeNull();
    expect(result.current.chatFor({ owner: 'new', repo: 'repo', number: 2 })?.turns[0].body).toBe('kept');
  });

  it('caps the store at the 200 most recently saved entries', () => {
    const now = Date.now();
    const entries: Record<string, PRChat> = {};
    for (let i = 0; i < 205; i++) {
      entries[`acme/widgets#${i}`] = { savedAt: now - (205 - i) * 1000, lastReadAt: 0, turns: [{ id: `t${i}`, role: 'ai', body: `b${i}`, ts: now }] };
    }
    localStorage.setItem(STORE_KEY, JSON.stringify(entries));
    const { result } = setup();
    for (let i = 0; i < 5; i++) expect(result.current.chatFor({ ...A, number: i })).toBeNull();
    expect(result.current.chatFor({ ...A, number: 5 })?.turns[0].body).toBe('b5');
    expect(result.current.chatFor({ ...A, number: 204 })?.turns[0].body).toBe('b204');
  });
});

describe('migrateLegacyChatStorage', () => {
  const LEGACY_KEYS = [
    'connor-review.aiChat.v1',
    'connor-review.claudeThread.v1',
    'connor-review.claudeLocalThread.v1',
    'connor-review.claudeSummary.v1',
  ];

  function seedLegacy(base: number) {
    localStorage.setItem('connor-review.aiChat.v1', JSON.stringify({
      [A_KEY]: {
        savedAt: base + 50,
        turns: [
          { role: 'user', body: 'chat q', ts: base + 10 },
          { role: 'claude', body: 'chat a', ts: base + 50 },
        ],
      },
    }));
    localStorage.setItem('connor-review.claudeLocalThread.v1', JSON.stringify({
      [`${A_KEY}::src/widget.ts|3-7|RIGHT`]: {
        savedAt: base + 30,
        anchor: { path: 'src/widget.ts', line: 7, startLine: 3, side: 'RIGHT' },
        turns: [
          { role: 'user', body: 'line q', ts: base + 20 },
          { role: 'ai', body: 'line a', ts: base + 30 },
        ],
      },
    }));
    localStorage.setItem('connor-review.claudeThread.v1', JSON.stringify({
      [`${A_KEY}::THREAD_1`]: { loading: false, body: 'thread a', savedAt: base + 40 },
    }));
    localStorage.setItem('connor-review.claudeSummary.v1', JSON.stringify({
      'acme/widgets#2': { loading: false, body: 'summary a', savedAt: base + 5 },
    }));
  }

  it('migrates aiChat.v1, claudeLocalThread.v1, claudeThread.v1, claudeSummary.v1 into prChat.v1 sorted by ts, with lines/thread context, then removes old keys', () => {
    const base = Date.now() - DAY;
    seedLegacy(base);
    migrateLegacyChatStorage({ removeLegacy: true });

    const store = stored();
    const a = store[A_KEY];
    expect(a.turns.map((t) => [t.role, t.body])).toEqual([
      ['user', 'chat q'],
      ['user', 'line q'],
      ['ai', 'line a'],
      ['ai', 'thread a'],
      ['ai', 'chat a'],
    ]);
    for (const t of a.turns) {
      expect(t.migrated).toBe(true);
      expect(typeof t.id).toBe('string');
    }
    expect(a.turns[1].context).toEqual([{ kind: 'lines', path: 'src/widget.ts', startLine: 3, endLine: 7, side: 'RIGHT' }]);
    expect(a.turns[3].context).toEqual([{ kind: 'thread', path: null, line: null, url: null, excerpt: '' }]);
    expect(a.turns[0].context).toBeUndefined();
    expect(a.sessionId).toBeUndefined();
    expect(a.savedAt).toBe(base + 50);
    expect(a.lastReadAt).toBe(base + 50);

    expect(store['acme/widgets#2'].turns).toEqual([
      { id: expect.any(String), role: 'ai', body: 'summary a', ts: base + 5, migrated: true },
    ]);
    for (const k of LEGACY_KEYS) expect(localStorage.getItem(k)).toBeNull();
  });

  it('keeps old keys when removeLegacy is false', () => {
    seedLegacy(Date.now() - DAY);
    migrateLegacyChatStorage({ removeLegacy: false });
    expect(stored()[A_KEY].turns).toHaveLength(5);
    for (const k of LEGACY_KEYS) expect(localStorage.getItem(k)).not.toBeNull();
  });

  it('does not merge legacy data again for a PR that already has a prChat.v1 entry', () => {
    seedLegacy(Date.now() - DAY);
    migrateLegacyChatStorage({ removeLegacy: false });
    migrateLegacyChatStorage({ removeLegacy: false });
    expect(stored()[A_KEY].turns).toHaveLength(5);
  });

  it('the hook migrates on mount, removes old keys and does not show migrated replies as unread', () => {
    seedLegacy(Date.now() - DAY);
    const { result } = setup();
    expect(result.current.chatFor(A)?.turns).toHaveLength(5);
    expect(result.current.badgeFor(A)).toEqual({ kind: 'success' });
    for (const k of LEGACY_KEYS) expect(localStorage.getItem(k)).toBeNull();
  });

  it('parses the anchor from a local-thread key when the stored anchor is missing', () => {
    const ts = Date.now() - DAY;
    localStorage.setItem('connor-review.claudeLocalThread.v1', JSON.stringify({
      [`${A_KEY}::lib/a|b.rb|9-9|LEFT`]: {
        savedAt: ts,
        turns: [{ role: 'user', body: 'q', ts }, { role: 'ai', body: 'a', ts: ts + 1 }],
      },
    }));
    migrateLegacyChatStorage({ removeLegacy: false });
    expect(stored()[A_KEY].turns[0].context).toEqual([{ kind: 'lines', path: 'lib/a|b.rb', startLine: 9, endLine: 9, side: 'LEFT' }]);
  });
});

describe('usePRChat — issue chat', () => {
  const ISSUE_STORE_KEY = 'connor-review.issueChat.v1';
  const ISSUE_CHAT_URL = '/api/issues/:owner/:repo/:number/chat';

  it('posts to the issues chat route and stores under the issue key, separate from PR chat', async () => {
    const urls: string[] = [];
    server.use(
      http.post(ISSUE_CHAT_URL, ({ request }) => {
        urls.push(new URL(request.url).pathname);
        return sse(okReply('sess-i', 'sha-i', 'issue answer'));
      }),
      http.post(CHAT_URL, () => { throw new Error('PR chat route must not be hit'); }),
    );
    const { result } = setup({ storageKey: ISSUE_STORE_KEY, kind: 'issues' });
    act(() => { result.current.ask(A, 'what is this?'); });
    await waitFor(() => expect(result.current.chatFor(A)!.turns[1].status).toBeUndefined());

    expect(urls).toEqual(['/api/issues/acme/widgets/1/chat']);
    const issueStore = JSON.parse(localStorage.getItem(ISSUE_STORE_KEY) ?? '{}') as Record<string, PRChat>;
    expect(issueStore[A_KEY].turns.map((t) => t.body)).toEqual(['what is this?', 'issue answer']);
    expect(localStorage.getItem(STORE_KEY)).toBeNull();

    const pr = setup();
    expect(pr.result.current.chatFor(A)).toBeNull();
  });

  it('does not run legacy migration for a non-default store', () => {
    const ts = Date.now() - DAY;
    localStorage.setItem('connor-review.aiChat.v1', JSON.stringify({
      [A_KEY]: { savedAt: ts, turns: [{ role: 'user', body: 'q', ts }, { role: 'claude', body: 'a', ts: ts + 1 }] },
    }));
    const { result } = setup({ storageKey: ISSUE_STORE_KEY, kind: 'issues' });
    expect(result.current.chatFor(A)).toBeNull();
    expect(localStorage.getItem('connor-review.aiChat.v1')).not.toBeNull();
  });
});
