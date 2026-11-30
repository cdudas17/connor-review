import type { ChatContext } from './chatStream.js';

export type LineRef = { side: 'LEFT' | 'RIGHT'; line: number };
export type ChangeLookup = (path: string, changeKey: string) => LineRef | null;

const MAX_ATTACHMENTS = 4;
const MAX_TEXT_CHARS = 4000;
const COMMENT_SELECTOR = '.conversation-message, .thread-message';

function truncate(text: string): string {
  return text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS)}…[truncated]` : text;
}

function elementOf(node: Node): Element | null {
  return node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
}

/** The closest `selector` match that contains both ends of the range, if any. */
function sharedAncestor(range: Range, selector: string): Element | null {
  const start = elementOf(range.startContainer)?.closest(selector) ?? null;
  if (!start) return null;
  const end = elementOf(range.endContainer)?.closest(selector) ?? null;
  return start === end ? start : null;
}

function commentContext(el: Element, text: string): ChatContext {
  const line = el.getAttribute('data-comment-line');
  const n = line == null ? NaN : Number(line);
  return {
    kind: 'comment',
    url: el.getAttribute('data-comment-url'),
    author: el.getAttribute('data-comment-author'),
    path: el.getAttribute('data-comment-path'),
    line: Number.isFinite(n) ? n : null,
    text: truncate(text),
  };
}

/** Selected text of one diff file, from its first to its last selected row,
 * so a range that starts above the file doesn't drag in the file header. */
function fileText(range: Range, firstCell: Element, lastCell: Element): string {
  const sub = range.cloneRange();
  const firstRow = firstCell.closest('tr') ?? firstCell;
  const lastRow = lastCell.closest('tr') ?? lastCell;
  // Both rows intersect the range, so an end that isn't inside a row lies beyond it.
  if (!firstRow.contains(range.startContainer)) sub.setStartBefore(firstRow);
  if (!lastRow.contains(range.endContainer)) sub.setEndAfter(lastRow);
  return sub.toString();
}

/** True when the range selects some of `el`'s text, not merely touching its
 * edge (a triple-click ends at offset 0 of the next row). */
function covers(range: Range, el: Element): boolean {
  if (!range.intersectsNode(el)) return false;
  const inner = document.createRange();
  inner.selectNodeContents(el);
  if (range.compareBoundaryPoints(Range.START_TO_START, inner) > 0) inner.setStart(range.startContainer, range.startOffset);
  if (range.compareBoundaryPoints(Range.END_TO_END, inner) < 0) inner.setEnd(range.endContainer, range.endOffset);
  return inner.toString() !== '';
}

function linesContext(range: Range, file: Element, lookup: ChangeLookup): ChatContext | null {
  const path = file.getAttribute('data-diff-path');
  if (!path) return null;
  const cells = Array.from(file.querySelectorAll('[data-change-key]')).filter((c) => covers(range, c));
  if (cells.length === 0) return null;
  const right: number[] = [];
  const left: number[] = [];
  const seen = new Set<string>();
  for (const cell of cells) {
    const key = cell.getAttribute('data-change-key')!;
    if (seen.has(key)) continue;
    seen.add(key);
    const ref = lookup(path, key);
    if (!ref) continue;
    (ref.side === 'RIGHT' ? right : left).push(ref.line);
  }
  // A mixed insert/delete selection is reported against the new file.
  const side = right.length > 0 ? 'RIGHT' : 'LEFT';
  const lines = side === 'RIGHT' ? right : left;
  if (lines.length === 0) return null;
  const start = Math.min(...lines);
  const end = Math.max(...lines);
  return {
    kind: 'lines',
    path,
    ...(start !== end ? { startLine: start } : {}),
    endLine: end,
    side,
    text: truncate(fileText(range, cells[0], cells[cells.length - 1])),
  };
}

/** Resolve a DOM Range inside `root` into chat attachments. Returns [] for a collapsed range or one outside root. */
export function resolveSelection(range: Range, root: HTMLElement, lookup: ChangeLookup): ChatContext[] {
  if (range.collapsed || !root.contains(range.commonAncestorContainer)) return [];
  const text = range.toString();
  if (text.trim() === '') return [];

  const comment = sharedAncestor(range, COMMENT_SELECTOR);
  if (comment) return [commentContext(comment, text)];

  if (sharedAncestor(range, '[data-pr-section="description"]')) {
    return [{ kind: 'description', text: truncate(text) }];
  }

  const lines: ChatContext[] = [];
  for (const file of Array.from(root.querySelectorAll('[data-diff-path]'))) {
    if (lines.length >= MAX_ATTACHMENTS) break;
    if (!range.intersectsNode(file)) continue;
    const ctx = linesContext(range, file, lookup);
    if (ctx) lines.push(ctx);
  }
  if (lines.length > 0) return lines;

  return [{ kind: 'text', text: truncate(text) }];
}
