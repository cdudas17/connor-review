import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { server } from '../msw/server.js';
import { usePrStatuses } from '../../src/hooks/usePrStatuses.js';

const REFS = [{ owner: 'acme', repo: 'widgets', number: 1 }];
const STATUS = { state: 'open', ci: 'success', title: 'A PR', url: 'https://github.com/acme/widgets/pull/1' };

afterEach(() => vi.useRealTimers());

describe('usePrStatuses', () => {
  it('fetches statuses keyed by ref', async () => {
    const bodies: unknown[] = [];
    server.use(http.post('/api/trackers/pr-status', async ({ request }) => {
      bodies.push(await request.json());
      return HttpResponse.json({ statuses: { 'acme/widgets#1': STATUS } });
    }));
    const { result } = renderHook(() => usePrStatuses(REFS));
    await waitFor(() => expect(result.current['acme/widgets#1']).toEqual(STATUS));
    expect(bodies).toEqual([{ refs: REFS }]);
  });

  it('does not refetch when given an equal but new refs array, and polls every 60s', async () => {
    let calls = 0;
    server.use(http.post('/api/trackers/pr-status', () => {
      calls++;
      return HttpResponse.json({ statuses: {} });
    }));
    const { rerender, unmount } = renderHook(({ refs }) => usePrStatuses(refs), { initialProps: { refs: REFS } });
    await waitFor(() => expect(calls).toBe(1));
    rerender({ refs: REFS.map((r) => ({ ...r })) });
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toBe(1);
    unmount();
  });

  it('refetches after 60s while mounted and skips empty refs', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let calls = 0;
    server.use(http.post('/api/trackers/pr-status', () => {
      calls++;
      return HttpResponse.json({ statuses: {} });
    }));
    const empty = renderHook(() => usePrStatuses([]));
    const { unmount } = renderHook(() => usePrStatuses(REFS));
    await vi.waitFor(() => expect(calls).toBe(1));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    await vi.waitFor(() => expect(calls).toBe(2));
    unmount();
    empty.unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(calls).toBe(2);
  });
});
