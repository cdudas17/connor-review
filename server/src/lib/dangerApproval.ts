import { GhCliError, ghExec } from './ghExec.js';
import { flattenCiContexts } from './ciUrl.js';

export interface DangerTeam {
  name: string;
  /** e.g. `@Acme/widgets`; absent when Danger lists only individual reviewers. */
  githubTeam?: string;
  /** e.g. `['@alice', '@bob']`; present when Danger names them, with or without a GitHub team. */
  reviewers?: string[];
  /** e.g. `#widgets-reviews` */
  slackChannel: string;
  files: string[];
}

/** Danger's "N approving reviews required" error: any N reviewers, owning team optional. */
export interface DangerReviewsRequired {
  count: number;
  files: string[];
  /** e.g. `@Acme/widgets` */
  owners: string[];
  /** e.g. `#widgets` */
  channels: string[];
}

export interface DangerApproval {
  teams: DangerTeam[];
  reviewsRequired?: DangerReviewsRequired;
  /** True when Danger is the PR's only failing check and its only errors are approval ones. */
  approvalOnly: boolean;
}

type Ref = { owner: string; repo: string; number: number };

const APPROVAL_ERROR = 'You are modifying protected files.';
// Who-approves is `GitHub: @Org/team`, `Reviewers: a, b, …`, or both lines in that order.
const TEAM_RE = /<li><b>([^<]+)<\/b><br\s*\/?><i>(?:GitHub:\s*([^<]*?)<br\s*\/?>)?(?:Reviewers:\s*([^<]*?)<br\s*\/?>)?Slack:\s*(#[\w.-]+)<\/i><ul>([\s\S]*?)<\/ul>/g;
const CELL_SPLIT = /<td data-sticky="(?:true|false)">/;
const HEADING_RE = /^\s*<(?:b|h1)>([^<]+)<\/(?:b|h1)>/;
const REVIEWS_RE = /^(\d+) approving reviews? required/i;

const decode = (s: string) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();

/** Parses a Danger bot comment. Null unless it carries an approval error: the "protected files"
 * owning-team one or the "N approving reviews required" one. `otherErrors` counts any other Danger errors. */
export function parseDangerComment(body: string): { teams: DangerTeam[]; reviewsRequired?: DangerReviewsRequired; otherErrors: number } | null {
  if (!body.includes('data-danger-table')) return null;
  // Only the Errors table: warnings/messages use the same row markup.
  const errorsTable = body.match(/data-kind="Error"[\s\S]*?<\/table>/)?.[0];
  if (!errorsTable) return null;
  let teams: DangerTeam[] = [];
  let reviewsRequired: DangerReviewsRequired | undefined;
  let otherErrors = 0;
  for (const cell of errorsTable.split(CELL_SPLIT).slice(1)) {
    const heading = cell.match(HEADING_RE)?.[1];
    if (!heading) continue;
    const title = decode(heading);
    const reviews = title.match(REVIEWS_RE);
    if (title === APPROVAL_ERROR) {
      teams = [...cell.matchAll(TEAM_RE)].map(([, name, github, logins, slackChannel, files]) => {
        // Logins come with or without a leading `@`.
        const reviewers = logins?.split(',').map((l) => l.trim().replace(/^@/, '')).filter(Boolean).map((l) => `@${l}`);
        return {
          name: decode(name),
          ...(github ? { githubTeam: decode(github) } : {}),
          ...(reviewers ? { reviewers } : {}),
          slackChannel,
          files: [...files.matchAll(/<li>([^<]+)<\/li>/g)].map((f) => decode(f[1])),
        };
      });
      if (teams.length === 0) otherErrors++;
    } else if (reviews) {
      const owned = cell.match(/<em>([\s\S]*?)<\/em>/)?.[1] ?? '';
      const reachOut = owned.split(/reach out in/i)[1] ?? '';
      reviewsRequired = {
        count: Number(reviews[1]),
        files: [...(cell.match(/<ul>([\s\S]*?)<\/ul>/)?.[1] ?? '').matchAll(/<li>([^<]+)<\/li>/g)].map((f) => decode(f[1])),
        owners: [...new Set([...owned.matchAll(/>(@[\w./-]+)</g)].map((m) => m[1]))],
        channels: [...new Set([...reachOut.matchAll(/(#[\w-]+(?:\.[\w-]+)*)/g)].map((m) => m[1]))],
      };
    } else {
      otherErrors++;
    }
  }
  if (teams.length === 0 && !reviewsRequired) return null;
  return { teams, ...(reviewsRequired ? { reviewsRequired } : {}), otherErrors };
}

const CHECK_FIELDS = `__typename ... on CheckRun { name status conclusion detailsUrl } ... on StatusContext { context state targetUrl }`;
const PR_FIELDS = `commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes { ${CHECK_FIELDS} } } } } } }
  comments(last: 30) { nodes { body } }`;

const TTL_MS = 60_000;
const cache = new Map<string, { value: DangerApproval | null; expiresAt: number }>();
export function __resetDangerCache(): void { cache.clear(); }

const keyOf = (r: Ref) => `${r.owner}/${r.repo}#${r.number}`.toLowerCase();
const isDanger = (name: string) => /^danger\b/i.test(name);

interface GqlPr {
  commits?: { nodes?: Array<{ commit?: { statusCheckRollup?: { contexts?: { nodes?: Parameters<typeof flattenCiContexts>[0] } } | null } }> };
  comments?: { nodes?: Array<{ body?: string } | null> };
}

function toApproval(pr: GqlPr): DangerApproval | null {
  const checks = flattenCiContexts(pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes);
  const failing = checks.filter((c) => c.isFailure);
  if (!failing.some((c) => isDanger(c.name))) return null;
  const comments = (pr.comments?.nodes ?? []).map((c) => c?.body ?? '');
  // The newest Danger comment is the current verdict.
  const latest = comments.reverse().find((b) => b.includes('data-danger-table'));
  const parsed = latest ? parseDangerComment(latest) : null;
  if (!parsed) return null;
  return {
    teams: parsed.teams,
    ...(parsed.reviewsRequired ? { reviewsRequired: parsed.reviewsRequired } : {}),
    approvalOnly: parsed.otherErrors === 0 && failing.every((c) => isDanger(c.name)),
  };
}

/** Danger team-approval state per PR, keyed `owner/repo#n` (lowercased); PRs without one are omitted. */
export async function fetchDangerApprovals(refs: Ref[], opts: { fresh?: boolean } = {}): Promise<Record<string, DangerApproval>> {
  const out: Record<string, DangerApproval> = {};
  const now = Date.now();
  const todo = new Map<string, Ref>();
  for (const r of refs) {
    const key = keyOf(r);
    const hit = cache.get(key);
    if (!opts.fresh && hit && hit.expiresAt > now) {
      if (hit.value) out[key] = hit.value;
    } else {
      todo.set(key, r);
    }
  }
  const all = [...todo.entries()];
  // Comment bodies make each PR heavy, so query in small batches.
  for (let i = 0; i < all.length; i += BATCH) Object.assign(out, await fetchBatch(all.slice(i, i + BATCH), now));
  return out;
}

const BATCH = 15;

async function fetchBatch(entries: Array<[string, Ref]>, now: number): Promise<Record<string, DangerApproval>> {
  const out: Record<string, DangerApproval> = {};
  const body = entries
    .map(([, r], i) => `r${i}: repository(owner: ${JSON.stringify(r.owner)}, name: ${JSON.stringify(r.repo)}) { p${i}: pullRequest(number: ${Math.trunc(r.number)}) { ${PR_FIELDS} } }`)
    .join('\n');
  let raw: string;
  try {
    raw = await ghExec(['api', 'graphql', '-f', `query=query { ${body} }`]);
  } catch (e) {
    // gh exits non-zero when one alias errors but still prints the rest.
    if (!(e instanceof GhCliError) || !e.stdout) throw e;
    raw = e.stdout;
  }
  const data = (JSON.parse(raw) as { data?: Record<string, Record<string, GqlPr | null> | null> }).data ?? {};
  entries.forEach(([key], i) => {
    const pr = data[`r${i}`]?.[`p${i}`];
    const value = pr ? toApproval(pr) : null;
    cache.set(key, { value, expiresAt: now + TTL_MS });
    if (value) out[key] = value;
  });
  return out;
}
