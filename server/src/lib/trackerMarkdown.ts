export type PrRef = { owner: string; repo: string; number: number };
export type RepoRef = { owner: string; repo: string };
export type CellAddress = { tableIndex: number; rowIndex: number; columnIndex: number };

export function prRefKey(r: PrRef): string {
  return `${r.owner}/${r.repo}#${r.number}`;
}

// From the tracker skill, verbatim.
const SKILL_PR_REF_SOURCE =
  '\\[?((?:[\\w-]+\\/[\\w-]+)?#\\d+)\\]?(?:\\([^)]+\\))?\\s+(✅|🟡|📝|❌)(?:\\s+(?:merged|open|draft|closed))?(?:\\s+\\([^)]+\\))?';

const PR_LINK_RE = /\[[^\]]*\]\(\s*https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)[^)]*\)/g;
const PR_URL_RE = /https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/g;
const BARE_REF_RE = /(?<![\w/#&])(?:([\w-]+)\/([\w-]+))?#(\d+)\b/g;

function parseRefText(ref: string, defaultRepo: RepoRef): PrRef {
  const m = /^(?:([\w-]+)\/([\w-]+))?#(\d+)$/.exec(ref)!;
  return {
    owner: m[1] ?? defaultRepo.owner,
    repo: m[2] ?? defaultRepo.repo,
    number: Number(m[3]),
  };
}

export function extractPrRefs(text: string, defaultRepo: RepoRef): PrRef[] {
  const found: Array<{ index: number; ref: PrRef }> = [];
  const consumed: Array<[number, number]> = [];
  const overlaps = (s: number, e: number) => consumed.some(([cs, ce]) => s < ce && e > cs);

  // Links and bare URLs first: the URL is the most reliable source of owner/repo.
  for (const re of [PR_LINK_RE, PR_URL_RE]) {
    for (const m of text.matchAll(re)) {
      const start = m.index!;
      const end = start + m[0].length;
      if (overlaps(start, end)) continue;
      consumed.push([start, end]);
      found.push({ index: start, ref: { owner: m[1], repo: m[2], number: Number(m[3]) } });
    }
  }
  for (const m of text.matchAll(BARE_REF_RE)) {
    const start = m.index!;
    const end = start + m[0].length;
    if (overlaps(start, end)) continue;
    consumed.push([start, end]);
    found.push({ index: start, ref: parseRefText(m[0], defaultRepo) });
  }

  found.sort((a, b) => a.index - b.index);
  const seen = new Set<string>();
  const out: PrRef[] = [];
  for (const { ref } of found) {
    const key = prRefKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ref);
  }
  return out;
}

type Span = { start: number; end: number };
type Table = { rows: Array<Array<Span>> };

function stripCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

// Content spans (offsets within the line, between unescaped pipes) of each cell.
function cellSpans(line: string): Span[] {
  const pipes: number[] = [];
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '|' && line[i - 1] !== '\\') pipes.push(i);
  }
  const spans: Span[] = [];
  const leading = line.slice(0, pipes[0] ?? 0).trim() === '' && pipes.length > 0;
  const bounds = leading ? pipes : [-1, ...pipes];
  for (let i = 0; i < bounds.length; i++) {
    const start = bounds[i] + 1;
    const end = i + 1 < bounds.length ? bounds[i + 1] : line.length;
    if (i + 1 >= bounds.length && line.slice(start, end).trim() === '') break;
    spans.push({ start, end });
  }
  return spans;
}

const DELIMITER_ROW_RE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;

// Lines that cannot start or belong to a table: fenced code, HTML comments, blockquotes.
function skippedLines(lines: string[]): boolean[] {
  const skip = new Array<boolean>(lines.length).fill(false);
  let fence: string | null = null;
  let inComment = false;
  for (let i = 0; i < lines.length; i++) {
    const line = stripCr(lines[i]);
    if (fence) {
      skip[i] = true;
      const m = FENCE_RE.exec(line);
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && line.trim() === m[1]) {
        fence = null;
      }
      continue;
    }
    if (inComment) {
      skip[i] = true;
      if (line.includes('-->')) inComment = false;
      continue;
    }
    const f = FENCE_RE.exec(line);
    if (f) {
      fence = f[1];
      skip[i] = true;
      continue;
    }
    const open = line.indexOf('<!--');
    if (open !== -1) {
      skip[i] = true;
      if (!line.includes('-->', open + 4)) inComment = true;
      continue;
    }
    if (/^\s{0,3}>/.test(line)) skip[i] = true;
  }
  return skip;
}

type ParsedTable = { lineStart: number; lineEnd: number; bodyLines: number[]; table: Table };

// lineStart/lineEnd are inclusive line indexes; bodyLines are the body-row line indexes.
// Mirrors GFM: a header row with a matching delimiter row starts a table, and body rows
// continue until a blank line or another block; leading/trailing pipes are optional.
function parseTables(lines: string[]): ParsedTable[] {
  const skip = skippedLines(lines);
  const isBlock = (i: number) =>
    skip[i] || stripCr(lines[i]).trim() === '' || /^\s{0,3}#{1,6}(\s|$)/.test(lines[i]);
  const tables: ParsedTable[] = [];
  let i = 0;
  while (i < lines.length) {
    const header = stripCr(lines[i]);
    const delimiter = i + 1 < lines.length ? stripCr(lines[i + 1]) : '';
    if (
      !skip[i] &&
      !skip[i + 1] &&
      header.includes('|') &&
      delimiter.includes('|') &&
      DELIMITER_ROW_RE.test(delimiter) &&
      cellSpans(header).length === cellSpans(delimiter).length
    ) {
      const bodyLines: number[] = [];
      let j = i + 2;
      while (j < lines.length && !isBlock(j)) {
        bodyLines.push(j);
        j++;
      }
      tables.push({
        lineStart: i,
        lineEnd: j - 1,
        bodyLines,
        table: { rows: bodyLines.map((li) => cellSpans(stripCr(lines[li]))) },
      });
      i = j;
    } else {
      i++;
    }
  }
  return tables;
}

function locateCell(
  lines: string[],
  addr: CellAddress,
): { lineIndex: number; span: Span } | null {
  const t = parseTables(lines)[addr.tableIndex];
  const row = t?.table.rows[addr.rowIndex];
  const span = row?.[addr.columnIndex];
  if (!t || !span) return null;
  return { lineIndex: t.bodyLines[addr.rowIndex], span };
}

export function readCell(body: string, addr: CellAddress): string | null {
  const lines = body.split('\n');
  const loc = locateCell(lines, addr);
  if (!loc) return null;
  return stripCr(lines[loc.lineIndex]).slice(loc.span.start, loc.span.end).trim();
}

/** A cell's Markdown reduced to the text GitHub renders for it: backticks and
 * `**` removed, links replaced by their text, trimmed. */
export function plainCellText(md: string): string {
  return md
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\*\*/g, '')
    .replace(/`/g, '')
    .trim();
}

/** Index of the first body row of table `tableIndex` whose first cell's plain
 * text equals `label` (trimmed), or null. */
export function findRowByLabel(body: string, tableIndex: number, label: string): number | null {
  const lines = body.split('\n');
  const t = parseTables(lines)[tableIndex];
  if (!t) return null;
  const want = label.trim();
  for (let r = 0; r < t.table.rows.length; r++) {
    const span = t.table.rows[r][0];
    if (!span) continue;
    if (plainCellText(stripCr(lines[t.bodyLines[r]]).slice(span.start, span.end)) === want) return r;
  }
  return null;
}

/** The header-row text of the column `addr` points at, or null if there is no such column. */
export function readColumnHeader(body: string, addr: Pick<CellAddress, 'tableIndex' | 'columnIndex'>): string | null {
  const lines = body.split('\n');
  const t = parseTables(lines)[addr.tableIndex];
  if (!t) return null;
  const header = stripCr(lines[t.lineStart]);
  const span = cellSpans(header)[addr.columnIndex];
  return span ? header.slice(span.start, span.end).trim() : null;
}

export function writeCell(body: string, addr: CellAddress, value: string): string {
  const lines = body.split('\n');
  const loc = locateCell(lines, addr);
  if (!loc) throw new Error('CELL_NOT_FOUND');
  const line = lines[loc.lineIndex];
  const raw = line.slice(loc.span.start, loc.span.end);
  if (raw.trim() !== '') throw new Error('CELL_NOT_EMPTY');
  // Keep the cell's existing padding where there is any; otherwise pad with one space.
  const lead = raw.length >= 1 ? raw[0] : ' ';
  const trail = raw.length >= 2 ? raw[raw.length - 1] : ' ';
  lines[loc.lineIndex] =
    line.slice(0, loc.span.start) + lead + value + trail + line.slice(loc.span.end);
  return lines.join('\n');
}

/** Line range of the tracker block: the first H2 mentioning "tracker" (`h2`) up to,
 * not including, the next H1/H2 (`end`). Null when there is no tracker heading. */
export function findTrackerBlock(lines: string[]): { h2: number; end: number } | null {
  const h2 = lines.findIndex((l) => /^##\s/.test(l) && /tracker/i.test(l));
  if (h2 === -1) return null;
  let end = lines.length;
  for (let i = h2 + 1; i < lines.length; i++) {
    if (/^#{1,2}\s/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return { h2, end };
}

export function readStatusLine(body: string): { completed: number; total: number } | null {
  const lines = body.split('\n');
  const range = findTrackerBlock(lines);
  if (!range) return null;
  for (let i = range.h2 + 1; i < range.end; i++) {
    // Hand-written trackers word it differently, e.g. "9 of 16 rows merged".
    const m = /^\*\*Status:.*?(\d+) of (\d+)\b[^*\d]*?\bmerged/.exec(lines[i]);
    if (m) return { completed: Number(m[1]), total: Number(m[2]) };
  }
  return null;
}

export type PrState = 'merged' | 'open' | 'draft' | 'closed';
const STATE_MARKER: Record<PrState, string> = { merged: '✅', open: '🟡', draft: '📝', closed: '❌' };

/** Rewrites each tracker-table PR marker (and its optional state word) to match `states`; PRs missing from `states` keep theirs. */
export function syncPrMarkers(body: string, states: Record<string, PrState>, defaultRepo: RepoRef): string {
  const lines = body.split('\n');
  const range = findTrackerBlock(lines);
  if (!range) return body;
  const re = new RegExp(SKILL_PR_REF_SOURCE, 'gu');
  for (let i = range.h2 + 1; i < range.end; i++) {
    if (!lines[i].trimStart().startsWith('|')) continue;
    lines[i] = lines[i].replace(re, (match, ref: string, marker: string) => {
      const state = states[prRefKey(parseRefText(ref, defaultRepo))];
      if (!state || STATE_MARKER[state] === marker) return match;
      return match.replace(
        new RegExp(`${marker}(\\s+(?:merged|open|draft|closed)\\b)?`, 'u'),
        (_m, word?: string) => STATE_MARKER[state] + (word ? word.replace(/\S+$/, state) : ''),
      );
    });
  }
  return lines.join('\n');
}

export function recomputeStatusLine(
  body: string,
  mergedKeys: Set<string>,
  defaultRepo: RepoRef,
): string {
  const lines = body.split('\n');
  const range = findTrackerBlock(lines);
  if (!range) return body;
  const { h2, end } = range;

  const existing = lines.findIndex((l, i) => i > h2 && i < end && /^\*\*Status:.*\*\*\s*$/.test(l));
  // Some hand-written trackers count rows, unstarted ones included; keep their unit.
  const byRow = existing !== -1 && /\bof \d+ rows merged\b/.test(lines[existing]);

  let cellTotal = 0;
  let cellsMerged = 0;
  let rowTotal = 0;
  let rowsMerged = 0;
  const block = lines.slice(h2 + 1, end);
  for (const t of parseTables(block)) {
    t.table.rows.forEach((cells, r) => {
      const line = stripCr(block[t.bodyLines[r]]);
      let refs = 0;
      let mergedRefs = 0;
      for (const span of cells) {
        const m = new RegExp(SKILL_PR_REF_SOURCE).exec(line.slice(span.start, span.end));
        if (!m) continue;
        refs++;
        if (mergedKeys.has(prRefKey(parseRefText(m[1], defaultRepo)))) mergedRefs++;
      }
      cellTotal += refs;
      cellsMerged += mergedRefs;
      rowTotal++;
      if (refs > 0 && mergedRefs === refs) rowsMerged++;
    });
  }

  const [merged, total, unit] = byRow ? [rowsMerged, rowTotal, 'rows'] : [cellsMerged, cellTotal, 'PR cells'];
  const pct = total === 0 ? 0 : Math.round((merged / total) * 100);
  const status = `**Status: ${pct}% complete — ${merged} of ${total} ${unit} merged.**`;

  if (existing !== -1) {
    const cr = lines[existing].endsWith('\r') ? '\r' : '';
    lines[existing] = status + cr;
  } else {
    lines.splice(h2 + 1, 0, '', status);
    if (lines[h2 + 3] !== undefined && lines[h2 + 3].trim() !== '') lines.splice(h2 + 3, 0, '');
  }
  return lines.join('\n');
}
