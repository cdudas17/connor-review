import { describe, it, expect, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useViewedPaths } from '../../src/hooks/useViewedPaths.js';

const STORAGE_KEY = 'connor-review.viewedPaths.v1';
const PR_A = { owner: 'acme', repo: 'monorepo', number: 1 };
const PR_B = { owner: 'acme', repo: 'monorepo', number: 2 };

describe('useViewedPaths', () => {
  beforeEach(() => localStorage.clear());

  it('reports nothing viewed for an unknown PR', () => {
    const { result } = renderHook(() => useViewedPaths());
    expect(result.current.getViewedFor(PR_A).has('a.rb')).toBe(false);
  });

  it('reports nothing viewed for null identity, even auto-viewed paths', () => {
    const { result } = renderHook(() => useViewedPaths());
    expect(result.current.getViewedFor(null).has('sorbet/rbi/foo.rbi')).toBe(false);
  });

  it('marks a path as viewed and persists to localStorage', () => {
    const { result } = renderHook(() => useViewedPaths());
    act(() => result.current.setViewed(PR_A, 'path/to/file.rb', true));
    expect(result.current.getViewedFor(PR_A).has('path/to/file.rb')).toBe(true);
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY)!);
    expect(stored['acme/monorepo#1']).toEqual(['path/to/file.rb']);
  });

  it('toggles a path off when viewed=false', () => {
    const { result } = renderHook(() => useViewedPaths());
    act(() => result.current.setViewed(PR_A, 'a.rb', true));
    act(() => result.current.setViewed(PR_A, 'b.rb', true));
    act(() => result.current.setViewed(PR_A, 'a.rb', false));
    expect(result.current.getViewedFor(PR_A).has('a.rb')).toBe(false);
    expect(result.current.getViewedFor(PR_A).has('b.rb')).toBe(true);
  });

  it('keeps viewed sets scoped per PR', () => {
    const { result } = renderHook(() => useViewedPaths());
    act(() => result.current.setViewed(PR_A, 'a.rb', true));
    act(() => result.current.setViewed(PR_B, 'b.rb', true));
    expect(result.current.getViewedFor(PR_A).has('a.rb')).toBe(true);
    expect(result.current.getViewedFor(PR_A).has('b.rb')).toBe(false);
    expect(result.current.getViewedFor(PR_B).has('b.rb')).toBe(true);
  });

  it('survives a remount via localStorage', () => {
    const first = renderHook(() => useViewedPaths());
    act(() => first.result.current.setViewed(PR_A, 'a.rb', true));
    first.unmount();
    const second = renderHook(() => useViewedPaths());
    expect(second.result.current.getViewedFor(PR_A).has('a.rb')).toBe(true);
  });

  it('ignores malformed localStorage and starts empty', () => {
    localStorage.setItem(STORAGE_KEY, '{not json');
    const { result } = renderHook(() => useViewedPaths());
    expect(result.current.getViewedFor(PR_A).has('a.rb')).toBe(false);
  });

  it('marking the same path viewed=true twice is idempotent', () => {
    const { result } = renderHook(() => useViewedPaths());
    act(() => result.current.setViewed(PR_A, 'a.rb', true));
    act(() => result.current.setViewed(PR_A, 'a.rb', true));
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)['acme/monorepo#1']).toEqual(['a.rb']);
  });

  it('treats .rbi files as viewed by default', () => {
    const { result } = renderHook(() => useViewedPaths());
    expect(result.current.getViewedFor(PR_A).has('sorbet/rbi/gems/foo.rbi')).toBe(true);
    expect(result.current.getViewedFor(PR_A).has('app/models/foo.rb')).toBe(false);
  });

  it('keeps an unchecked auto-viewed file unviewed for that PR only, across remounts', () => {
    const first = renderHook(() => useViewedPaths());
    act(() => first.result.current.setViewed(PR_A, 'x.rbi', false));
    first.unmount();
    const { result } = renderHook(() => useViewedPaths());
    expect(result.current.getViewedFor(PR_A).has('x.rbi')).toBe(false);
    expect(result.current.getViewedFor(PR_B).has('x.rbi')).toBe(true);
    act(() => result.current.setViewed(PR_A, 'x.rbi', true));
    expect(result.current.getViewedFor(PR_A).has('x.rbi')).toBe(true);
  });
});
