import { describe, it, expect, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { server } from '../msw/server.js';
import { useWorkJobs } from '../../src/hooks/useWorkJobs.js';
import type { WorkJob, WorkJobEvent } from '../../src/lib/api.js';

const ISSUE = { owner: 'acme', repo: 'widgets', number: 5 };
const enc = new TextEncoder();
const input = {
  cell: { tableIndex: 0, rowIndex: 1, columnIndex: 2 },
  rowLabel: 'Row', rowText: 'Do it', repo: { owner: 'acme', repo: 'widgets' }, repoPath: '/tmp/widgets',
};

const job = (over: Partial<WorkJob> = {}): WorkJob => ({
  id: 'job-1', issue: ISSUE, cell: input.cell, rowLabel: 'Row', repo: input.repo,
  state: 'running', createdAt: 1, ...over,
});

const frame = (jobId: string, event: WorkJobEvent) => `event: job\ndata: ${JSON.stringify({ jobId, event })}\n\n`;

function controlledStream() {
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
  return {
    response: () => new HttpResponse(body, { headers: { 'content-type': 'text/event-stream' } }),
    push: (jobId: string, e: WorkJobEvent) => ctrl.enqueue(enc.encode(frame(jobId, e))),
    ping: () => ctrl.enqueue(enc.encode(': ping\n\n')),
    close: () => { try { ctrl.close(); } catch { /* closed */ } },
  };
}

describe('useWorkJobs', () => {
  it('opens ONE stream for the issue and tracks every job on it', async () => {
    const s = controlledStream();
    const streamQueries: Array<string | null> = [];
    server.use(
      http.get('/api/work-jobs', () => HttpResponse.json({ jobs: [
        job(), job({ id: 'job-2', state: 'queued' }), job({ id: 'job-0', state: 'done', prUrl: 'https://x/pr/1' }),
      ] })),
      http.get('/api/work-jobs/stream', ({ request }) => {
        streamQueries.push(new URL(request.url).searchParams.get('issue'));
        return s.response();
      }),
    );
    const { result, unmount } = renderHook(() => useWorkJobs(ISSUE));
    await waitFor(() => expect(result.current.jobs).toHaveLength(3));
    await waitFor(() => expect(streamQueries).toEqual(['acme/widgets#5']));

    act(() => {
      s.push('job-1', { type: 'delta', text: 'hi' });
      s.ping();
      s.push('job-2', { type: 'state', state: 'running' });
    });
    await waitFor(() => expect(result.current.eventsFor('job-1')).toEqual([{ type: 'delta', text: 'hi' }]));
    await waitFor(() => expect(result.current.jobs.find((j) => j.id === 'job-2')?.state).toBe('running'));
    expect(result.current.eventsFor('job-0')).toEqual([]);

    act(() => {
      s.push('job-1', { type: 'pr', url: 'https://github.com/acme/widgets/pull/9', ref: { owner: 'acme', repo: 'widgets', number: 9 } });
      s.push('job-1', { type: 'state', state: 'done' });
    });
    await waitFor(() => expect(result.current.jobs.find((j) => j.id === 'job-1')).toMatchObject({
      state: 'done', prUrl: 'https://github.com/acme/widgets/pull/9',
    }));
    expect(streamQueries).toHaveLength(1);
    unmount();
  });

  it('start posts the job and its events arrive on the issue stream; abort calls DELETE', async () => {
    const s = controlledStream();
    let posted: unknown;
    let deleted: string | undefined;
    server.use(
      http.get('/api/work-jobs', () => HttpResponse.json({ jobs: [] })),
      http.post('/api/issues/:owner/:repo/:number/work', async ({ request, params }) => {
        posted = { url: `${params.owner}/${params.repo}/${params.number}`, body: await request.json() };
        return HttpResponse.json({ job: job({ id: 'job-2', state: 'queued' }) });
      }),
      http.get('/api/work-jobs/stream', () => s.response()),
      http.delete('/api/work-jobs/:id', ({ params }) => {
        deleted = String(params.id);
        return HttpResponse.json({ aborted: true });
      }),
    );
    const { result, unmount } = renderHook(() => useWorkJobs(ISSUE));
    await act(async () => { await result.current.start(input); });
    expect(posted).toEqual({ url: 'acme/widgets/5', body: input });
    expect(result.current.jobs.map((j) => j.id)).toEqual(['job-2']);
    await waitFor(() => expect(() => s.push('job-2', { type: 'state', state: 'running' })).not.toThrow());
    await waitFor(() => expect(result.current.jobs[0].state).toBe('running'));
    expect(await act(() => result.current.abort('job-2'))).toBe(true);
    expect(deleted).toBe('job-2');
    unmount();
  });

  it('adds a job started elsewhere when its events show up', async () => {
    const s = controlledStream();
    let lists = 0;
    server.use(
      http.get('/api/work-jobs', () => {
        lists++;
        return HttpResponse.json({ jobs: lists > 1 ? [job({ id: 'other-tab' })] : [] });
      }),
      http.get('/api/work-jobs/stream', () => s.response()),
    );
    const { result, unmount } = renderHook(() => useWorkJobs(ISSUE));
    await waitFor(() => expect(lists).toBe(1));
    await waitFor(() => expect(() => s.push('other-tab', { type: 'delta', text: 'x' })).not.toThrow());
    await waitFor(() => expect(result.current.jobs.map((j) => j.id)).toEqual(['other-tab']));
    expect(result.current.eventsFor('other-tab')).toEqual([{ type: 'delta', text: 'x' }]);
    unmount();
  });

  it('drops a started job when the issue changed while the POST was in flight', async () => {
    let releasePost!: () => void;
    const postGate = new Promise<void>((r) => { releasePost = r; });
    server.use(
      http.get('/api/work-jobs', () => HttpResponse.json({ jobs: [] })),
      http.post('/api/issues/:owner/:repo/:number/work', async () => {
        await postGate;
        return HttpResponse.json({ job: job({ id: 'job-3', state: 'queued' }) });
      }),
      http.get('/api/work-jobs/stream', () => controlledStream().response()),
    );
    const { result, rerender, unmount } = renderHook(({ issue }) => useWorkJobs(issue), { initialProps: { issue: ISSUE } });
    let pending!: Promise<WorkJob | null>;
    act(() => { pending = result.current.start(input); });
    rerender({ issue: { owner: 'acme', repo: 'widgets', number: 6 } });
    let returned: WorkJob | null | undefined;
    await act(async () => { releasePost(); returned = await pending; });
    expect(returned).toBeNull();
    expect(result.current.jobs).toEqual([]);
    unmount();
  });

  it('reconnects when the stream drops, marking jobs the server no longer has as lost', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let lists = 0;
      let streams = 0;
      server.use(
        http.get('/api/work-jobs', () => {
          lists++;
          return HttpResponse.json({ jobs: lists === 1 ? [job()] : [] });
        }),
        http.get('/api/work-jobs/stream', () => {
          streams++;
          const s = controlledStream();
          if (streams === 1) setTimeout(() => s.close(), 10);
          return s.response();
        }),
      );
      const { result, unmount } = renderHook(() => useWorkJobs(ISSUE));
      await waitFor(() => expect(result.current.jobs).toHaveLength(1));
      await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
      await waitFor(() => expect(streams).toBe(2));
      await waitFor(() => expect(result.current.jobs[0]).toMatchObject({ state: 'failed', error: expect.stringMatching(/^Lost/) }));
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('calls onFinished once when a watched job finishes, not for jobs listed already finished', async () => {
    const s = controlledStream();
    const onFinished = vi.fn();
    server.use(
      http.get('/api/work-jobs', () => HttpResponse.json({ jobs: [job(), job({ id: 'old', state: 'done' })] })),
      http.get('/api/work-jobs/stream', () => s.response()),
    );
    const { result, unmount } = renderHook(() => useWorkJobs(ISSUE, onFinished));
    await waitFor(() => expect(result.current.jobs).toHaveLength(2));
    await waitFor(() => expect(() => s.push('job-1', { type: 'state', state: 'done' })).not.toThrow());
    await waitFor(() => expect(onFinished).toHaveBeenCalledTimes(1));
    expect(onFinished.mock.calls[0][0]).toMatchObject({ id: 'job-1', state: 'done' });
    unmount();
  });

  it('does nothing without an issue', async () => {
    const { result } = renderHook(() => useWorkJobs(null));
    expect(result.current.jobs).toEqual([]);
    await expect(result.current.start(input)).rejects.toThrow();
  });
});
