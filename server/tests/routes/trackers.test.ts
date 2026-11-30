import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../src/lib/ghExec.js', () => {
  const ghExec = vi.fn();
  class GhCliError extends Error {
    override readonly name = 'GhCliError';
    constructor(public code: string, message: string, public stderr: string, public stdout: string = '') {
      super(message);
    }
  }
  return { ghExec, GhCliError };
});

import { buildServer } from '../../src/index.js';
import { ghExec, GhCliError } from '../../src/lib/ghExec.js';
import { __resetTrackersCaches } from '../../src/routes/trackers.js';

const mocked = ghExec as unknown as ReturnType<typeof vi.fn>;

const search = (id: string, number: number) => ({
  id, number, title: `T${number}`, url: `u${number}`, updatedAt: `2026-06-0${number}T00:00:00Z`,
  repository: { name: 'monorepo', nameWithOwner: 'acme/monorepo' },
});

describe('GET /api/trackers/mine', () => {
  beforeEach(() => { mocked.mockReset(); __resetTrackersCaches(); });

  it('keeps only parentless issues with sub-issues or a tracker H2', async () => {
    mocked.mockResolvedValueOnce(JSON.stringify([search('A', 1), search('B', 2), search('C', 3), search('D', 4)]));
    mocked.mockResolvedValueOnce(JSON.stringify({ data: { nodes: [
      { id: 'A', body: '', parent: { number: 9 }, subIssuesSummary: { total: 3, completed: 1 } },
      { id: 'B', body: 'nothing here', parent: null, subIssuesSummary: { total: 0, completed: 0 } },
      { id: 'C', body: '## Progress tracker\n- [ ] x', parent: null, subIssuesSummary: { total: 0, completed: 0 } },
      { id: 'D', body: '', parent: null, subIssuesSummary: { total: 4, completed: 2 } },
    ] } }));
    const app = await buildServer();
    const res = await app.inject({ url: '/api/trackers/mine?owner=acme' });
    expect(res.statusCode).toBe(200);
    const { trackers } = res.json();
    expect(trackers.map((t: { number: number }) => t.number)).toEqual([4, 3]);
    expect(trackers[0]).toMatchObject({ owner: 'acme', repo: 'monorepo', completed: 2, total: 4 });
    const args = mocked.mock.calls[0][0] as string[];
    expect(args[args.indexOf('--author') + 1]).toBe('@me');
    expect(args[args.indexOf('--owner') + 1]).toBe('acme');
    await app.close();
  });

  it('uses the Markdown Status line for progress when the tracker has no sub-issues', async () => {
    mocked.mockResolvedValueOnce(JSON.stringify([search('E', 5)]));
    mocked.mockResolvedValueOnce(JSON.stringify({ data: { nodes: [
      { id: 'E', body: '## Removal tracker\n\n**Status: 91% complete — 52 of 57 PR cells merged.**\n', parent: null, subIssuesSummary: { total: 0, completed: 0 } },
    ] } }));
    const app = await buildServer();
    const { trackers } = (await app.inject({ url: '/api/trackers/mine' })).json();
    expect(trackers[0]).toMatchObject({ number: 5, completed: 52, total: 57 });
    await app.close();
  });

  it('caches results for repeat calls', async () => {
    mocked.mockResolvedValueOnce('[]');
    const app = await buildServer();
    await app.inject({ url: '/api/trackers/mine' });
    await app.inject({ url: '/api/trackers/mine' });
    expect(mocked).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it('fresh=1 bypasses the cache', async () => {
    mocked.mockResolvedValue('[]');
    const app = await buildServer();
    await app.inject({ url: '/api/trackers/mine' });
    await app.inject({ url: '/api/trackers/mine?fresh=1' });
    expect(mocked).toHaveBeenCalledTimes(2);
    await app.close();
  });
});

interface Spec { n: number; repo?: string; kids?: Spec[] }
function gql(spec: Spec) {
  const mk = (s: Spec, withKids: boolean): Record<string, unknown> => ({
    number: s.n, title: `I${s.n}`, state: 'OPEN', url: `u${s.n}`,
    repository: { name: s.repo ?? 'monorepo', owner: { login: 'acme' } },
    subIssuesSummary: { total: s.kids?.length ?? 0, completed: 0 },
    ...(withKids ? { subIssues: { nodes: (s.kids ?? []).map((k) => mk(k, false)) } } : {}),
  });
  return mk(spec, true);
}
/** Serve each issue's own response keyed by "repo#number". */
function stage(specs: Spec[]) {
  const byKey = new Map<string, Spec>(specs.map((s) => [`${s.repo ?? 'monorepo'}#${s.n}`, s]));
  mocked.mockImplementation(async (args: string[]) => {
    const get = (k: string) => args.find((a) => a.startsWith(`${k}=`))!.slice(k.length + 1);
    const spec = byKey.get(`${get('repo')}#${get('number')}`);
    return JSON.stringify({ data: { repository: { issue: spec ? gql(spec) : null } } });
  });
}

describe('GET /api/trackers/:owner/:repo/:number/tree', () => {
  beforeEach(() => { mocked.mockReset(); __resetTrackersCaches(); });

  it('builds a 3-level tree, fetching cross-repo children from their own repo', async () => {
    stage([
      { n: 1, kids: [{ n: 2, repo: 'other', kids: [{ n: 4 }] }, { n: 3 }] },
      { n: 2, repo: 'other', kids: [{ n: 4, kids: [{ n: 5 }] }] },
      { n: 4, kids: [{ n: 5 }] },
    ]);
    const app = await buildServer();
    const res = await app.inject({ url: '/api/trackers/acme/monorepo/1/tree' });
    expect(res.statusCode).toBe(200);
    const tree = res.json();
    expect(tree.number).toBe(1);
    expect(tree.truncated).toBeUndefined();
    expect(tree.children.map((c: { number: number }) => c.number)).toEqual([2, 3]);
    expect(tree.children[0].repo).toBe('other');
    expect(tree.children[0].children[0].number).toBe(4);
    expect(tree.children[0].children[0].children[0].number).toBe(5);
    await app.close();
  });

  it('caps at 100 nodes and flags the root truncated', async () => {
    const kids = Array.from({ length: 50 }, (_, i) => ({ n: 100 + i }));
    const specs: Spec[] = [{ n: 1, kids }];
    for (const k of kids) specs.push({ n: k.n, kids: [{ n: k.n + 1000 }, { n: k.n + 2000 }] });
    // Root's staged response must also show the grandchildren for its children.
    specs[0] = { n: 1, kids: specs.slice(1).map((s) => ({ ...s })) };
    stage(specs);
    const app = await buildServer();
    const tree = (await app.inject({ url: '/api/trackers/acme/monorepo/1/tree' })).json();
    const count = (n: { children: unknown[] }): number =>
      1 + (n.children as Array<{ children: unknown[] }>).reduce((a, c) => a + count(c), 0);
    expect(count(tree)).toBe(100);
    expect(tree.truncated).toBe(true);
    await app.close();
  });

  it('flags truncated when the depth-4 cap leaves deeper levels unexpanded', async () => {
    stage([
      { n: 1, kids: [{ n: 2, kids: [{ n: 3, kids: [{ n: 4, kids: [{ n: 5 }] }] }] }] },
      { n: 2, kids: [{ n: 3, kids: [{ n: 4, kids: [{ n: 5 }] }] }] },
      { n: 3, kids: [{ n: 4, kids: [{ n: 5 }] }] },
      { n: 4, kids: [{ n: 5 }] },
    ]);
    const app = await buildServer();
    const tree = (await app.inject({ url: '/api/trackers/acme/monorepo/1/tree' })).json();
    expect(tree.children[0].children[0].children[0].number).toBe(4);
    expect(tree.children[0].children[0].children[0].children).toEqual([]); // level 5 not returned
    expect(tree.truncated).toBe(true);
    await app.close();
  });

  it('flags truncated when a node reports more sub-issues than were returned', async () => {
    mocked.mockImplementation(async () => JSON.stringify({ data: { repository: { issue: {
      number: 1, title: 'I1', state: 'OPEN', url: 'u1',
      repository: { name: 'monorepo', owner: { login: 'acme' } },
      subIssuesSummary: { total: 60, completed: 0 },
      subIssues: { nodes: [{
        number: 2, title: 'I2', state: 'OPEN', url: 'u2',
        repository: { name: 'monorepo', owner: { login: 'acme' } },
        subIssuesSummary: { total: 0, completed: 0 },
      }] },
    } } } }));
    const app = await buildServer();
    const tree = (await app.inject({ url: '/api/trackers/acme/monorepo/1/tree' })).json();
    expect(tree.children).toHaveLength(1);
    expect(tree.truncated).toBe(true);
    await app.close();
  });

  it('fetches expandable nodes in parallel with at most 4 in flight', async () => {
    const kids = Array.from({ length: 10 }, (_, i) => ({ n: 10 + i, kids: [{ n: 100 + i }] }));
    const byNum = new Map(kids.map((k) => [k.n, k]));
    let inFlight = 0; let peak = 0;
    mocked.mockImplementation(async (args: string[]) => {
      const n = Number(args.find((a) => a.startsWith('number='))!.slice(7));
      inFlight++; peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return JSON.stringify({ data: { repository: { issue: gql(n === 1 ? { n: 1, kids } : byNum.get(n)!) } } });
    });
    const app = await buildServer();
    const tree = (await app.inject({ url: '/api/trackers/acme/monorepo/1/tree' })).json();
    expect(peak).toBe(4);
    expect(tree.children.map((c: { number: number }) => c.number)).toEqual(kids.map((k) => k.n));
    expect(tree.children.map((c: { children: Array<{ number: number }> }) => c.children[0].number))
      .toEqual(kids.map((k) => k.n + 90));
    await app.close();
  });

  it('404s when the issue is missing', async () => {
    stage([]);
    const app = await buildServer();
    const res = await app.inject({ url: '/api/trackers/acme/monorepo/9/tree' });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});

const prNode = (over: Record<string, unknown> = {}, rollup?: string) => ({
  state: 'OPEN', isDraft: false, merged: false, title: 'A PR', url: 'https://github.com/x/y/pull/1',
  commits: { nodes: [{ commit: { statusCheckRollup: rollup ? { state: rollup } : null } }] },
  ...over,
});

describe('POST /api/trackers/pr-status', () => {
  beforeEach(() => { mocked.mockReset(); __resetTrackersCaches(); });

  it('resolves refs across two repos in one gh call and maps state and CI', async () => {
    mocked.mockResolvedValueOnce(JSON.stringify({ data: {
      r0: { p0: prNode({ isDraft: true }, 'SUCCESS') },
      r1: { p1: prNode({ state: 'MERGED', merged: true }, 'FAILURE') },
      r2: { p2: prNode({}, 'ERROR') },
      r3: { p3: prNode({}, 'PENDING') },
      r4: { p4: prNode({ state: 'CLOSED' }, 'EXPECTED') },
      r5: { p5: prNode({}) },
      r6: { p6: null },
    } }));
    const app = await buildServer();
    const refs = [
      { owner: 'a', repo: 'one', number: 1 }, { owner: 'b', repo: 'two', number: 2 },
      { owner: 'a', repo: 'one', number: 3 }, { owner: 'a', repo: 'one', number: 4 },
      { owner: 'a', repo: 'one', number: 5 }, { owner: 'a', repo: 'one', number: 6 },
      { owner: 'a', repo: 'one', number: 7 },
    ];
    const res = await app.inject({ method: 'POST', url: '/api/trackers/pr-status', payload: { refs } });
    expect(res.statusCode).toBe(200);
    const { statuses } = res.json();
    expect(mocked).toHaveBeenCalledTimes(1);
    const query = (mocked.mock.calls[0][0] as string[]).find((a) => a.startsWith('query='))!;
    expect(query).toContain('r0: repository(owner: "a", name: "one")');
    expect(query).toContain('r1: repository(owner: "b", name: "two")');
    expect(query).toContain('p1: pullRequest(number: 2)');
    expect(statuses['a/one#1']).toMatchObject({ state: 'draft', ci: 'success', title: 'A PR' });
    expect(statuses['b/two#2']).toMatchObject({ state: 'merged', ci: 'failure' });
    expect(statuses['a/one#3'].ci).toBe('failure');
    expect(statuses['a/one#4'].ci).toBe('pending');
    expect(statuses['a/one#5']).toMatchObject({ state: 'closed', ci: 'pending' });
    expect(statuses['a/one#6']).toMatchObject({ state: 'open', ci: null });
    expect(statuses['a/one#7']).toBeUndefined();
    await app.close();
  });

  it('keeps partial data when gh exits non-zero because one ref is not a PR', async () => {
    mocked.mockRejectedValueOnce(new GhCliError('GH_CLI_FAILED', 'failed', 'gh: Could not resolve to a PullRequest', JSON.stringify({
      data: { r0: { p0: null }, r1: { p1: prNode({}, 'SUCCESS') }, r2: null },
      errors: [{ type: 'NOT_FOUND', path: ['r0', 'p0'] }],
    })));
    const app = await buildServer();
    const refs = [
      { owner: 'a', repo: 'one', number: 1 }, { owner: 'a', repo: 'one', number: 2 },
      { owner: 'b', repo: 'gone', number: 3 },
    ];
    const res = await app.inject({ method: 'POST', url: '/api/trackers/pr-status', payload: { refs } });
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json().statuses)).toEqual(['a/one#2']);
    await app.inject({ method: 'POST', url: '/api/trackers/pr-status', payload: { refs } });
    expect(mocked).toHaveBeenCalledTimes(1); // unknowns are negative-cached
    await app.close();
  });

  it('still fails when gh errors without usable data', async () => {
    mocked.mockRejectedValueOnce(new GhCliError('AUTH_REQUIRED', 'auth', 'gh auth login', ''));
    const app = await buildServer();
    const res = await app.inject({ method: 'POST', url: '/api/trackers/pr-status', payload: { refs: [{ owner: 'a', repo: 'one', number: 1 }] } });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('serves repeat refs from the 60s cache', async () => {
    mocked.mockResolvedValue(JSON.stringify({ data: { r0: { p0: prNode() } } }));
    const app = await buildServer();
    const payload = { refs: [{ owner: 'a', repo: 'one', number: 1 }] };
    await app.inject({ method: 'POST', url: '/api/trackers/pr-status', payload });
    const res = await app.inject({ method: 'POST', url: '/api/trackers/pr-status', payload });
    expect(mocked).toHaveBeenCalledTimes(1);
    expect(res.json().statuses['a/one#1'].state).toBe('open');
    await app.close();
  });

  it('rejects more than 200 refs', async () => {
    const refs = Array.from({ length: 201 }, (_, i) => ({ owner: 'a', repo: 'one', number: i + 1 }));
    const app = await buildServer();
    const res = await app.inject({ method: 'POST', url: '/api/trackers/pr-status', payload: { refs } });
    expect(res.statusCode).toBe(400);
    expect(mocked).not.toHaveBeenCalled();
    await app.close();
  });
});

describe('POST /api/issues/:owner/:repo/:number/comments', () => {
  beforeEach(() => { mocked.mockReset(); __resetTrackersCaches(); });

  it('passes the body on stdin and returns the comment url', async () => {
    mocked.mockResolvedValueOnce('https://github.com/acme/monorepo/issues/5#issuecomment-1\n');
    const app = await buildServer();
    const res = await app.inject({
      method: 'POST', url: '/api/issues/acme/monorepo/5/comments', payload: { body: 'hello `world`' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ url: 'https://github.com/acme/monorepo/issues/5#issuecomment-1' });
    expect(mocked).toHaveBeenCalledWith(
      ['issue', 'comment', '5', '--repo', 'acme/monorepo', '--body-file', '-'],
      { input: 'hello `world`' },
    );
    await app.close();
  });

  it('400s on an empty body', async () => {
    const app = await buildServer();
    const res = await app.inject({ method: 'POST', url: '/api/issues/acme/monorepo/5/comments', payload: { body: '  ' } });
    expect(res.statusCode).toBe(400);
    await app.close();
  });
});
