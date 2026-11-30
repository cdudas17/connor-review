import { describe, it, expect, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { server } from '../msw/server.js';
import { useTrackers } from '../../src/hooks/useTrackers.js';

const REF = { owner: 'acme', repo: 'widgets', number: 7 };
const TRACKER = { ...REF, title: 'Tracker', url: 'https://github.com/acme/widgets/issues/7', updatedAt: '2026-01-01T00:00:00Z', completed: 1, total: 3 };

beforeEach(() => localStorage.clear());

describe('useTrackers', () => {
  it('loads trackers for the owner and refreshes', async () => {
    const owners: Array<string | null> = [];
    server.use(http.get('/api/trackers/mine', ({ request }) => {
      owners.push(new URL(request.url).searchParams.get('owner'));
      return HttpResponse.json({ trackers: [TRACKER] });
    }));
    const { result } = renderHook(() => useTrackers('acme'));
    await waitFor(() => expect(result.current.trackers).toEqual([TRACKER]));
    expect(owners).toEqual(['acme']);
    act(() => result.current.refresh());
    await waitFor(() => expect(owners).toHaveLength(2));
  });

  it('paints the last-seen list on remount before the live fetch lands', async () => {
    server.use(http.get('/api/trackers/mine', () => HttpResponse.json({ trackers: [TRACKER] })));
    const first = renderHook(() => useTrackers('acme'));
    await waitFor(() => expect(first.result.current.trackers).toEqual([TRACKER]));
    first.unmount();

    const updated = { ...TRACKER, completed: 2 };
    server.use(http.get('/api/trackers/mine', () => HttpResponse.json({ trackers: [updated] })));
    const second = renderHook(() => useTrackers('acme'));
    expect(second.result.current.trackers).toEqual([TRACKER]);
    await waitFor(() => expect(second.result.current.trackers).toEqual([updated]));
  });

  it('surfaces fetch errors', async () => {
    server.use(http.get('/api/trackers/mine', () => HttpResponse.json({ code: 'GH_FAILED', message: 'nope' }, { status: 500 })));
    const { result } = renderHook(() => useTrackers('acme'));
    await waitFor(() => expect(result.current.error?.code).toBe('GH_FAILED'));
  });

  it('pins survive a remount, dedupe, and unpin', async () => {
    const first = renderHook(() => useTrackers('acme'));
    await waitFor(() => expect(first.result.current.loading).toBe(false));
    act(() => { first.result.current.pin(REF); first.result.current.pin(REF); });
    expect(first.result.current.pinned).toEqual([REF]);
    first.unmount();

    const second = renderHook(() => useTrackers('acme'));
    expect(second.result.current.pinned).toEqual([REF]);
    await waitFor(() => expect(second.result.current.loading).toBe(false));
    act(() => second.result.current.unpin(REF));
    expect(second.result.current.pinned).toEqual([]);
    expect(JSON.parse(localStorage.getItem('connor-review.issues2Pins.v1')!)).toEqual([]);
  });
});
