import type { CellAddress, PrRef, PrStatus } from './api.js';

/** GitHub renders PR refs as hovercard links; markdown links to PRs only carry the href. */
const PR_LINK_SELECTOR = 'a[data-hovercard-type="pull_request"], a[href*="/pull/"]';
const PR_HREF = /github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/i;
const STEP_HEADER = /^\s*\d+\.\s/;
const PR_HEADER = /\bPRs?\b/i;
/** `PR scope`, `PR title`… describe the PR rather than hold it. */
const PR_DESCRIPTIVE_HEADER = /scope|description|title|item/i;

const ICON_PATHS: Record<PrStatus['state'], string> = {
  merged: 'M5.45 5.154A4.25 4.25 0 0 0 9.25 7.5h1.378a2.251 2.251 0 1 1 0 1.5H9.25A5.734 5.734 0 0 1 5 7.123v3.505a2.25 2.25 0 1 1-1.5 0V5.372a2.25 2.25 0 1 1 1.95-.218ZM4.25 13.5a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5Zm8.5-4.5a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5ZM5 3.25a.75.75 0 1 0 0 .005V3.25Z',
  open: 'M1.5 3.25a2.25 2.25 0 1 1 3 2.122v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.25 2.25 0 0 1 1.5 3.25Zm5.677-.177L9.573.677A.25.25 0 0 1 10 .854V2.5h1A2.5 2.5 0 0 1 13.5 5v5.628a2.251 2.251 0 1 1-1.5 0V5a1 1 0 0 0-1-1h-1v1.646a.25.25 0 0 1-.427.177L7.177 3.427a.25.25 0 0 1 0-.354ZM3.75 2.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm0 9.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm8.25.75a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0Z',
  draft: 'M3.25 1A2.25 2.25 0 0 1 4 5.372v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.251 2.251 0 0 1 3.25 1Zm9.5 14a2.25 2.25 0 1 1 0-4.5 2.25 2.25 0 0 1 0 4.5ZM2.5 3.25a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0ZM3.25 12a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm9.5 0a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5ZM14 7.5a1.25 1.25 0 1 1-2.5 0 1.25 1.25 0 0 1 2.5 0Zm0-4.25a1.25 1.25 0 1 1-2.5 0 1.25 1.25 0 0 1 2.5 0Z',
  closed: 'M3.25 1A2.25 2.25 0 0 1 4 5.372v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.251 2.251 0 0 1 3.25 1Zm9.5 5.5a.75.75 0 0 1 .75.75v3.378a2.251 2.251 0 1 1-1.5 0V7.25a.75.75 0 0 1 .75-.75Zm-2.03-5.273a.75.75 0 0 1 1.06 0l.97.97.97-.97a.748.748 0 0 1 1.265.332.75.75 0 0 1-.205.729l-.97.97.97.97a.751.751 0 0 1-.018 1.042.751.751 0 0 1-1.042.018l-.97-.97-.97.97a.749.749 0 0 1-1.275-.326.749.749 0 0 1 .215-.734l.97-.97-.97-.97a.75.75 0 0 1 0-1.06ZM2.5 3.25a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0ZM3.25 12a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm9.5 0a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Z',
};

export const prRefKey = (r: PrRef) => `${r.owner}/${r.repo}#${r.number}`;
export const cellKey = (a: CellAddress) => `${a.tableIndex}:${a.rowIndex}:${a.columnIndex}`;

export function prRefFromHref(href: string | null): PrRef | null {
  const m = href?.match(PR_HREF);
  return m ? { owner: m[1], repo: m[2], number: Number(m[3]) } : null;
}

function prLinks(root: ParentNode): Array<{ link: HTMLAnchorElement; ref: PrRef }> {
  const out: Array<{ link: HTMLAnchorElement; ref: PrRef }> = [];
  for (const link of root.querySelectorAll<HTMLAnchorElement>(PR_LINK_SELECTOR)) {
    const ref = prRefFromHref(link.getAttribute('href'));
    if (ref) out.push({ link, ref });
  }
  return out;
}

/** PR refs linked from rendered issue HTML, deduped, in document order. */
export function prRefsInHtml(html: string): PrRef[] {
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  const seen = new Map<string, PrRef>();
  for (const { ref } of prLinks(tpl.content)) {
    const key = prRefKey(ref);
    if (!seen.has(key)) seen.set(key, ref);
  }
  return [...seen.values()];
}

function stateIcon(state: PrStatus['state']): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('fill', 'currentColor');
  path.setAttribute('d', ICON_PATHS[state]);
  svg.appendChild(path);
  return svg;
}

/** Inserts a live state icon + CI dot after every PR link under `root` (the link
 * and the surrounding text stay as written) and routes link clicks to `onOpen`.
 * Links whose status isn't known yet get no marker. Returns a cleanup. */
export function decoratePrLinks(
  root: HTMLElement,
  statuses: Record<string, PrStatus>,
  onOpen: (r: PrRef) => void,
): () => void {
  const undo: Array<() => void> = [];
  for (const { link, ref } of prLinks(root)) {
    const onClick = (e: MouseEvent) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
      e.preventDefault();
      onOpen(ref);
    };
    link.addEventListener('click', onClick);
    undo.push(() => link.removeEventListener('click', onClick));

    const status = statuses[prRefKey(ref)];
    if (!status) continue;
    const marker = document.createElement('span');
    marker.className = 'pr-live';
    marker.title = `${status.state}${status.ci ? ` · CI ${status.ci}` : ''} — ${status.title}`;
    const icon = document.createElement('span');
    icon.className = `pr-live-icon pr-live-${status.state}`;
    icon.appendChild(stateIcon(status.state));
    marker.appendChild(icon);
    if (status.ci) {
      const dot = document.createElement('span');
      dot.className = `pr-live-ci pr-live-ci-${status.ci}`;
      marker.appendChild(dot);
    }
    link.after(marker);
    undo.push(() => marker.remove());
  }
  return () => { for (const u of undo) u(); };
}

export function tableRows(table: HTMLTableElement): { header: HTMLTableRowElement | null; body: HTMLTableRowElement[] } {
  const rows = [...table.rows];
  const theadRow = table.tHead?.rows[0] ?? null;
  if (theadRow) return { header: theadRow, body: rows.filter((r) => r.parentElement !== table.tHead) };
  return { header: rows[0] ?? null, body: rows.slice(1) };
}

const hasPrLink = (cell: Element | undefined) => !!cell && prLinks(cell).length > 0;
export const isEmptyCell = (cell: Element | undefined) => !!cell && (cell.textContent ?? '').trim() === '';

/** Column indexes holding PR refs: numbered step headers (`1. Add member id`),
 * PR headers that aren't descriptive (`PR`, `Web PR`, not `PR scope`), and any
 * column where a body cell links a PR. */
export function findPrColumns(table: HTMLTableElement): number[] {
  const { header, body } = tableRows(table);
  if (!header) return [];
  const cols: number[] = [];
  for (let i = 0; i < header.cells.length; i++) {
    const title = header.cells[i].textContent ?? '';
    const isPrHeader = STEP_HEADER.test(title) || (PR_HEADER.test(title) && !PR_DESCRIPTIVE_HEADER.test(title));
    if (isPrHeader || body.some((r) => hasPrLink(r.cells[i]))) cols.push(i);
  }
  return cols;
}

/** Tables in the section under the first H2 mentioning "tracker", up to the next
 * H1/H2. `tableIndex` counts every table in `root` in document order. */
export function findTrackerTables(root: HTMLElement): Array<{ table: HTMLTableElement; tableIndex: number }> {
  const out: Array<{ table: HTMLTableElement; tableIndex: number }> = [];
  let tableIndex = 0;
  let state: 'before' | 'in' | 'after' = 'before';
  for (const el of root.querySelectorAll('h1, h2, table')) {
    if (el instanceof HTMLTableElement) {
      if (state === 'in') out.push({ table: el, tableIndex });
      tableIndex++;
    } else if (state === 'in') {
      state = 'after';
    } else if (state === 'before' && el.tagName === 'H2' && /tracker/i.test(el.textContent ?? '')) {
      state = 'in';
    }
  }
  return out;
}

/** The body cell at `addr` of a tracker table under `root`, if it exists. */
export function findTrackerCell(root: HTMLElement, addr: CellAddress): HTMLTableCellElement | null {
  const hit = findTrackerTables(root).find((t) => t.tableIndex === addr.tableIndex);
  return hit ? tableRows(hit.table).body[addr.rowIndex]?.cells[addr.columnIndex] ?? null : null;
}

/** Every PR link (not deduped) in the tracker table `tableIndex` of rendered `html`. */
export function prRefsInTrackerTable(html: string, tableIndex: number): PrRef[] {
  const root = document.createElement('div');
  root.innerHTML = html;
  const hit = findTrackerTables(root).find((t) => t.tableIndex === tableIndex);
  return hit ? prLinks(hit.table).map((l) => l.ref) : [];
}
