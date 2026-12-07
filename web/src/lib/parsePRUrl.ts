export interface ParsedPR { owner: string; repo: string; number: number; }

const PR_PATH = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:[\/?#].*)?$/;

export function parsePRUrl(input: string): ParsedPR | null {
  try {
    const u = new URL(input.trim());
    if (u.hostname !== 'github.com') return null;
    const match = PR_PATH.exec(u.pathname);
    if (!match) return null;
    return { owner: match[1], repo: match[2], number: Number(match[3]) };
  } catch {
    return null;
  }
}

export interface BatchParseResult {
  prs: ParsedPR[];
  invalidCount: number;
  /** How many entries in `prs` were resolved via `opts.defaultRepo` (i.e.
   *  bare `#N` refs with no repo mention nearby). Non-zero means the
   *  paste didn't name a repo and the caller's default carried the day —
   *  a good signal to surface a "change target repo" affordance to the
   *  user before they commit. */
  resolvedViaDefault: number;
}

function dedupe(prs: ParsedPR[]): ParsedPR[] {
  const seen = new Set<string>();
  const out: ParsedPR[] = [];
  for (const p of prs) {
    const key = `${p.owner}/${p.repo}#${p.number}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

// Match a github.com PR URL anywhere in the input. Path characters are
// restricted to what GitHub actually uses in owner/repo/number so the
// match stops at surrounding prose punctuation (commas, close-parens,
// close-brackets, trailing dots). The trailing group swallows optional
// `/changes`, `?query`, or `#anchor` suffixes without eating the prose
// that follows.
const PR_URL_ANYWHERE = /https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+(?:[/?#][^\s)>\],]*)?/g;

// `owner/repo#N` shorthand anywhere in the input, e.g. `acme/web#12345`.
// Owner/repo characters match GitHub's real slug rules (alphanumeric plus
// `._-`). Preceded by a non-word boundary so we don't match inside a
// larger token.
const OWNER_REPO_HASH = /(?<![\w/])([\w.-]+)\/([\w.-]+)#(\d+)/g;

// Bare `#NNN` reference — a `#` followed by digits at a word boundary and
// NOT preceded by anything that would turn it into a color, anchor, or an
// `owner/repo#N` (that's handled above). Match position is used later to
// pair with the nearest preceding repo mention.
const BARE_HASH_NUM = /(?<![\w#/])#(\d+)\b/g;

// Repo mention like `acme/web` or `acme/monorepo` in prose. Excludes
// team-style pings preceded by `@` (`@acme/platform`) and paths inside
// URLs (a `/` before the owner would mean we're already inside a URL
// path). Match position is used to associate the mention with any bare
// `#N` refs that come after it.
const REPO_MENTION = /(?<![@\w/])([\w.-]+)\/([\w.-]+)(?![\w/#-])/g;

export function parsePRUrls(input: string, opts?: { defaultRepo?: { owner: string; repo: string } }): BatchParseResult {
  const trimmed = input.trim();
  if (trimmed.length === 0) return { prs: [], invalidCount: 0, resolvedViaDefault: 0 };

  const prs: ParsedPR[] = [];
  let resolvedViaDefault = 0;

  // 1) Full github.com PR URLs — highest confidence. Handles the common
  //    Slack/DM paste shape where each URL is followed by a short
  //    description in prose.
  const urlMatches = trimmed.match(PR_URL_ANYWHERE) ?? [];
  for (const m of urlMatches) {
    const parsed = parsePRUrl(m);
    if (parsed) prs.push(parsed);
  }

  // 2) `owner/repo#N` shorthand.
  for (const m of trimmed.matchAll(OWNER_REPO_HASH)) {
    const [, owner, repo, num] = m;
    prs.push({ owner, repo, number: Number(num) });
  }

  const explicit = [...prs];

  // 3) Bare `#N` refs, paired with the most recent preceding repo mention.
  //    Falls back to `opts.defaultRepo` when the message never named a
  //    repo (e.g. Slack replies where the parent thread had the context).
  //    Skips bare refs entirely when no repo can be inferred.
  const mentions: Array<{ index: number; owner: string; repo: string }> = [];
  for (const m of trimmed.matchAll(REPO_MENTION)) {
    // Skip the mention if we're inside a URL we already parsed above.
    const overlapsUrl = urlMatches.some((u) => {
      const start = trimmed.indexOf(u);
      return start >= 0 && m.index! >= start && m.index! < start + u.length;
    });
    if (overlapsUrl) continue;
    mentions.push({ index: m.index!, owner: m[1], repo: m[2] });
  }
  for (const m of trimmed.matchAll(BARE_HASH_NUM)) {
    const idx = m.index!;
    // Skip if this bare `#N` is actually the tail of an `owner/repo#N`
    // shorthand we already captured (i.e., there's a `owner/repo` slug
    // directly before the `#`).
    const before = trimmed.slice(Math.max(0, idx - 40), idx);
    if (/[\w.-]+\/[\w.-]+$/.test(before)) continue;
    // Slack link text like `web #12` sits next to its pasted URL; don't add #12 again in another repo.
    const named = /([\w.-]+)\s?$/.exec(before)?.[1];
    if (named && explicit.some((p) => p.repo === named && p.number === Number(m[1]))) continue;
    // Find the most recent repo mention that comes before this ref.
    const nearest = mentions.filter((r) => r.index < idx).pop();
    const repoCtx = nearest ?? opts?.defaultRepo;
    if (!repoCtx) continue;
    if (!nearest && opts?.defaultRepo) resolvedViaDefault++;
    prs.push({ owner: repoCtx.owner, repo: repoCtx.repo, number: Number(m[1]) });
  }

  // "Invalid" = a whitespace-delimited token that LOOKED like a URL
  // (contained `://`) but didn't yield a PR match. Prose tokens don't
  // count against the invalid tally.
  let invalidCount = 0;
  for (const tok of trimmed.split(/\s+/)) {
    if (!tok.includes('://')) continue;
    if (urlMatches.some((m) => tok.includes(m))) continue;
    invalidCount++;
  }
  return { prs: dedupe(prs), invalidCount, resolvedViaDefault };
}
