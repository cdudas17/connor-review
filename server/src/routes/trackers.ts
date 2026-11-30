import type { FastifyInstance } from 'fastify';
import { ghExec, GhCliError } from '../lib/ghExec.js';
import { fetchDangerApprovals } from '../lib/dangerApproval.js';
import { prRefKey, readStatusLine, type PrRef } from '../lib/trackerMarkdown.js';

const TRACKERS_TTL_MS = 60 * 1000;
const trackersCache = new Map<string, { value: unknown; expiresAt: number }>();
const prStatusCache = new Map<string, { value: PrStatus | null; expiresAt: number }>();

/** Test-only helper: drop the in-memory caches between cases. */
export function __resetTrackersCaches(): void {
  trackersCache.clear();
  prStatusCache.clear();
}

const TREE_FETCH_CONCURRENCY = 4;
const MAX_PR_REFS = 200;

/** Map with at most `limit` concurrent calls; results keep input order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const i = cursor++;
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export interface PrStatus {
  state: 'merged' | 'open' | 'draft' | 'closed';
  ci: 'success' | 'failure' | 'pending' | null;
  title: string;
  url: string;
}

interface GqlPr {
  state: string;
  isDraft: boolean;
  merged: boolean;
  title: string;
  url: string;
  commits?: { nodes?: Array<{ commit?: { statusCheckRollup?: { state?: string } | null } | null } | null> } | null;
}

function toPrStatus(p: GqlPr): PrStatus {
  const state: PrStatus['state'] = p.merged || p.state === 'MERGED' ? 'merged'
    : p.state === 'CLOSED' ? 'closed'
    : p.isDraft ? 'draft'
    : 'open';
  const rollup = p.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state;
  const ci: PrStatus['ci'] = rollup === 'SUCCESS' ? 'success'
    : rollup === 'FAILURE' || rollup === 'ERROR' ? 'failure'
    : rollup === 'PENDING' || rollup === 'EXPECTED' ? 'pending'
    : null;
  return { state, ci, title: p.title, url: p.url };
}

const PR_FIELDS = `state isDraft merged title url commits(last:1){nodes{commit{statusCheckRollup{state}}}}`;

function hasGraphqlData(stdout: string | undefined): boolean {
  if (!stdout) return false;
  try {
    const d = (JSON.parse(stdout) as { data?: unknown }).data;
    return typeof d === 'object' && d !== null;
  } catch {
    return false;
  }
}

/** Resolve many PR refs (across repos) with one GraphQL call; unknown PRs are omitted. 60s per-ref cache. */
export async function fetchPrStatuses(refs: PrRef[], opts: { fresh?: boolean } = {}): Promise<Record<string, PrStatus>> {
  const out: Record<string, PrStatus> = {};
  const now = Date.now();
  const todo = new Map<string, PrRef>();
  for (const ref of refs) {
    const key = prRefKey(ref);
    if (key in out || todo.has(key)) continue;
    const hit = prStatusCache.get(key);
    if (!opts.fresh && hit && hit.expiresAt > now) {
      if (hit.value) out[key] = hit.value;
    } else {
      todo.set(key, ref);
    }
  }
  if (todo.size === 0) return out;

  const entries = [...todo.entries()];
  const body = entries
    .map(([, r], i) => `r${i}: repository(owner: ${JSON.stringify(r.owner)}, name: ${JSON.stringify(r.repo)}) { p${i}: pullRequest(number: ${Math.trunc(r.number)}) { ${PR_FIELDS} } }`)
    .join('\n');
  let raw: string;
  try {
    raw = await ghExec(['api', 'graphql', '-f', `query=query { ${body} }`]);
  } catch (e) {
    // gh exits non-zero when any alias errors (e.g. a ref that is an issue, not a PR) but
    // still prints the partial data on stdout. Use it if present; otherwise rethrow.
    if (!(e instanceof GhCliError) || !hasGraphqlData(e.stdout)) throw e;
    raw = e.stdout;
  }
  const data = (JSON.parse(raw) as { data?: Record<string, Record<string, GqlPr | null> | null> }).data ?? {};
  entries.forEach(([key], i) => {
    const pr = data[`r${i}`]?.[`p${i}`] ?? null;
    const value = pr ? toPrStatus(pr) : null;
    prStatusCache.set(key, { value, expiresAt: now + TRACKERS_TTL_MS });
    if (value) out[key] = value;
  });
  return out;
}

const MAX_DEPTH = 4; // node levels, root included
const MAX_NODES = 100;
const TRACKER_HEADING_RE = /^##\s.*tracker/im;

export interface TrackerSummary {
  owner: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  updatedAt: string;
  completed: number;
  total: number;
}

export interface TrackerNode {
  owner: string;
  repo: string;
  number: number;
  title: string;
  state: 'open' | 'closed';
  url: string;
  completed: number;
  total: number;
  children: TrackerNode[];
  truncated?: true;
}

const ROOT_DETAILS_QUERY = /* GraphQL */ `
  query TrackerRoots($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Issue {
        id
        body
        parent { number }
        subIssuesSummary { total completed }
      }
    }
  }
`;

const SUB_ISSUE_FIELDS = `
  number title state url
  repository { name owner { login } }
  subIssuesSummary { total completed }
`;

const TREE_QUERY = /* GraphQL */ `
  query TrackerTree($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      issue(number: $number) {
        ${SUB_ISSUE_FIELDS}
        subIssues(first: 50) { nodes { ${SUB_ISSUE_FIELDS} } }
      }
    }
  }
`;

interface GqlIssue {
  number: number;
  title: string;
  state: string;
  url: string;
  repository: { name: string; owner: { login: string } };
  subIssuesSummary?: { total: number; completed: number } | null;
  subIssues?: { nodes?: GqlIssue[] } | null;
}

function toNode(i: GqlIssue): TrackerNode {
  return {
    owner: i.repository.owner.login,
    repo: i.repository.name,
    number: i.number,
    title: i.title,
    state: i.state === 'OPEN' ? 'open' : 'closed',
    url: i.url,
    completed: i.subIssuesSummary?.completed ?? 0,
    total: i.subIssuesSummary?.total ?? 0,
    children: [],
  };
}

export function sendGhError(e: unknown, reply: { code: (n: number) => { send: (b: unknown) => unknown } }): boolean {
  if (!(e instanceof GhCliError)) return false;
  const status = e.code === 'AUTH_REQUIRED' ? 401
    : e.code === 'RATE_LIMITED' ? 429
    : e.code === 'GH_API_ERROR' ? 502
    : 500;
  reply.code(status).send({ code: e.code, message: e.message, stderr: e.stderr });
  return true;
}

async function fetchIssue(owner: string, repo: string, number: number): Promise<GqlIssue | null> {
  const out = await ghExec([
    'api', 'graphql',
    '-f', `query=${TREE_QUERY}`,
    '-F', `owner=${owner}`,
    '-F', `repo=${repo}`,
    '-F', `number=${number}`,
  ]);
  const parsed = JSON.parse(out) as { data?: { repository?: { issue?: GqlIssue | null } } };
  return parsed.data?.repository?.issue ?? null;
}

interface SearchNode {
  id: string;
  number: number;
  title: string;
  url: string;
  updatedAt: string;
  repository?: { name?: string; nameWithOwner?: string };
}

export async function registerTrackersRoutes(app: FastifyInstance) {
  app.get<{ Querystring: { owner?: string; fresh?: string } }>('/api/trackers/mine', async (req, reply) => {
    const owner = (req.query.owner ?? '').trim();
    const cacheKey = owner;
    const cached = trackersCache.get(cacheKey);
    if (req.query.fresh !== '1' && cached && cached.expiresAt > Date.now()) return cached.value;

    try {
      const args = [
        'search', 'issues',
        '--author', '@me',
        '--state', 'open',
        '--json', 'id,number,title,url,repository,updatedAt',
        '--limit', '100',
      ];
      if (owner) args.push('--owner', owner);
      const parsedSearch = JSON.parse(await ghExec(args));
      const found: SearchNode[] = Array.isArray(parsedSearch) ? parsedSearch : [];
      const candidates = found.filter((n) => n.id && n.number && n.repository?.nameWithOwner);

      const details = new Map<string, { body: string; hasParent: boolean; total: number; completed: number }>();
      if (candidates.length > 0) {
        const gqlArgs = ['api', 'graphql', '-f', `query=${ROOT_DETAILS_QUERY}`];
        for (const c of candidates) gqlArgs.push('-f', `ids[]=${c.id}`);
        const parsed = JSON.parse(await ghExec(gqlArgs)) as {
          data?: { nodes?: Array<{
            id?: string; body?: string; parent?: { number: number } | null;
            subIssuesSummary?: { total: number; completed: number } | null;
          } | null> };
        };
        for (const n of parsed.data?.nodes ?? []) {
          if (!n?.id) continue;
          details.set(n.id, {
            body: n.body ?? '',
            hasParent: !!n.parent,
            total: n.subIssuesSummary?.total ?? 0,
            completed: n.subIssuesSummary?.completed ?? 0,
          });
        }
      }

      const trackers: TrackerSummary[] = [];
      for (const c of candidates) {
        const d = details.get(c.id);
        if (!d || d.hasParent) continue;
        if (!(d.total > 0 || TRACKER_HEADING_RE.test(d.body))) continue;
        const [ownerLogin, repo] = c.repository!.nameWithOwner!.split('/');
        const progress = d.total > 0 ? d : readStatusLine(d.body) ?? d;
        trackers.push({
          owner: ownerLogin, repo, number: c.number, title: c.title, url: c.url,
          updatedAt: c.updatedAt, completed: progress.completed, total: progress.total,
        });
      }
      trackers.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
      const result = { trackers };
      trackersCache.set(cacheKey, { value: result, expiresAt: Date.now() + TRACKERS_TTL_MS });
      return result;
    } catch (e) {
      if (sendGhError(e, reply)) return;
      throw e;
    }
  });

  app.get<{ Params: { owner: string; repo: string; number: string } }>(
    '/api/trackers/:owner/:repo/:number/tree',
    async (req, reply) => {
      const { owner, repo } = req.params;
      const number = parseInt(req.params.number, 10);
      if (!owner || !repo || !Number.isFinite(number)) {
        reply.code(400).send({ code: 'BAD_PARAMS', message: 'owner, repo, and numeric number are required' });
        return;
      }
      try {
        const rootIssue = await fetchIssue(owner, repo, number);
        if (!rootIssue) {
          reply.code(404).send({ code: 'NOT_FOUND', message: `Issue ${owner}/${repo}#${number} not found` });
          return;
        }
        const root = toNode({ ...rootIssue, repository: rootIssue.repository ?? { name: repo, owner: { login: owner } } });
        let count = 1;
        let truncated = false;
        // Breadth-first; each queue entry carries the issue response whose
        // subIssues we have yet to attach (children live in their own repo,
        // so every expansion is a fresh fetch from that child's repo).
        let level: Array<{ node: TrackerNode; issue: GqlIssue }> = [{ node: root, issue: rootIssue }];
        for (let depth = 0; depth < MAX_DEPTH - 1 && level.length > 0; depth++) {
          const next: Array<{ node: TrackerNode; issue: GqlIssue }> = [];
          for (let li = 0; li < level.length; li++) {
            const { node, issue } = level[li];
            const kids = issue.subIssues?.nodes ?? [];
            if (node.total > kids.length) truncated = true;
            for (const k of kids) {
              if (count >= MAX_NODES) { truncated = true; break; }
              const child = toNode(k);
              node.children.push(child);
              count++;
              if (child.total > 0) next.push({ node: child, issue: k });
            }
            if (count >= MAX_NODES) {
              if (level.slice(li + 1).some((e) => e.node.total > 0)) truncated = true;
              break;
            }
          }
          // Expand next level: fetch each child's own sub-issues from its repo.
          level = [];
          if (next.length === 0) break;
          if (depth + 2 >= MAX_DEPTH || count >= MAX_NODES) {
            truncated = true;
            break;
          }
          const fetched = await mapLimit(next, TREE_FETCH_CONCURRENCY, (n) =>
            fetchIssue(n.node.owner, n.node.repo, n.node.number));
          next.forEach((n, i) => {
            const full = fetched[i];
            if (full) level.push({ node: n.node, issue: full });
          });
        }
        if (truncated) root.truncated = true;
        return root;
      } catch (e) {
        if (sendGhError(e, reply)) return;
        throw e;
      }
    },
  );

  app.post<{ Body: { refs?: PrRef[]; fresh?: boolean } }>('/api/pulls/danger-approvals', async (req, reply) => {
    const refs = req.body?.refs;
    if (!Array.isArray(refs) || refs.length > MAX_PR_REFS
      || !refs.every((r) => r && typeof r.owner === 'string' && typeof r.repo === 'string' && Number.isInteger(r.number) && r.number > 0)) {
      reply.code(400).send({ code: 'BAD_PARAMS', message: `refs must be up to ${MAX_PR_REFS} {owner, repo, number}` });
      return;
    }
    try {
      return { approvals: await fetchDangerApprovals(refs, { fresh: req.body?.fresh === true }) };
    } catch (e) {
      if (sendGhError(e, reply)) return;
      throw e;
    }
  });

  app.post<{ Body: { refs?: PrRef[]; fresh?: boolean } }>('/api/trackers/pr-status', async (req, reply) => {
    const refs = req.body?.refs;
    if (!Array.isArray(refs)) {
      reply.code(400).send({ code: 'BAD_PARAMS', message: 'refs array is required' });
      return;
    }
    if (refs.length > MAX_PR_REFS) {
      reply.code(400).send({ code: 'TOO_MANY_REFS', message: `At most ${MAX_PR_REFS} refs per request` });
      return;
    }
    if (!refs.every((r) => r && typeof r.owner === 'string' && typeof r.repo === 'string' && Number.isInteger(r.number) && r.number > 0)) {
      reply.code(400).send({ code: 'BAD_PARAMS', message: 'each ref needs owner, repo, and a positive integer number' });
      return;
    }
    try {
      return { statuses: await fetchPrStatuses(refs, { fresh: req.body?.fresh === true }) };
    } catch (e) {
      if (sendGhError(e, reply)) return;
      throw e;
    }
  });

  app.post<{ Params: { owner: string; repo: string; number: string }; Body: { body?: string } }>(
    '/api/issues/:owner/:repo/:number/comments',
    async (req, reply) => {
      const { owner, repo } = req.params;
      const number = parseInt(req.params.number, 10);
      const body = req.body?.body;
      if (!owner || !repo || !Number.isFinite(number) || typeof body !== 'string' || !body.trim()) {
        reply.code(400).send({ code: 'BAD_PARAMS', message: 'owner, repo, numeric number, and non-empty body are required' });
        return;
      }
      try {
        const out = await ghExec(
          ['issue', 'comment', String(number), '--repo', `${owner}/${repo}`, '--body-file', '-'],
          { input: body },
        );
        return { url: out.trim() };
      } catch (e) {
        if (sendGhError(e, reply)) return;
        throw e;
      }
    },
  );
}
