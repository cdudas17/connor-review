import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { resolveSelection, type ChangeLookup } from '../../src/lib/selectionContext.js';

type Row = { key: string; text: string };

/** One unified-view file block: three keyed cells per row, like react-diff-view. */
function fileHtml(path: string, rows: Row[]): string {
  const trs = rows.map((r) => {
    const n = r.key.slice(1);
    return `<tr class="diff-line">` +
      `<td class="diff-gutter" data-change-key="${r.key}">${n}</td>` +
      `<td class="diff-gutter" data-change-key="${r.key}">${n}</td>` +
      `<td class="diff-code" data-change-key="${r.key}">${r.text}</td></tr>`;
  }).join('');
  return `<section class="diff-file" data-diff-path="${path}">` +
    `<header class="diff-file-header"><code>${path}</code></header>` +
    `<table><tbody>${trs}</tbody></table></section>`;
}

const WIDGET_ROWS: Row[] = [
  { key: 'N3', text: 'const a = 1;' },
  { key: 'D4', text: 'const b = 2;' },
  { key: 'D5', text: 'const c = 3;' },
  { key: 'I4', text: 'const b = 20;' },
  { key: 'I5', text: 'const c = 30;' },
];

/** N rows: old line → new line (offset of +2 in these fixtures). */
const lookup: ChangeLookup = (_path, key) => {
  const n = Number(key.slice(1));
  if (key[0] === 'I') return { side: 'RIGHT', line: n };
  if (key[0] === 'D') return { side: 'LEFT', line: n };
  if (key[0] === 'N') return { side: 'RIGHT', line: n + 2 };
  return null;
};

let root: HTMLElement;

beforeEach(() => {
  root = document.createElement('div');
  root.className = 'drawer-main';
  document.body.appendChild(root);
});
afterEach(() => { root.remove(); document.body.innerHTML = ''; });

function code(path: string, key: string): HTMLElement {
  return root.querySelector(`[data-diff-path="${path}"] td.diff-code[data-change-key="${key}"]`) as HTMLElement;
}

/** Range from the start of `a`'s text to the end of `b`'s text. */
function rangeOver(a: Node, b: Node): Range {
  const r = document.createRange();
  r.setStart(a.firstChild ?? a, 0);
  const end = b.firstChild ?? b;
  r.setEnd(end, end.nodeType === Node.TEXT_NODE ? (end.textContent ?? '').length : end.childNodes.length);
  return r;
}

describe('resolveSelection', () => {
  it('diff selection over inserted+normal rows → one lines ctx, side RIGHT, start/end = min/max new line, text = range.toString()', () => {
    root.innerHTML = fileHtml('src/widget.ts', [
      { key: 'N1', text: 'import x;' },
      { key: 'I4', text: 'const b = 20;' },
      { key: 'I5', text: 'const c = 30;' },
    ]);
    const r = rangeOver(code('src/widget.ts', 'N1'), code('src/widget.ts', 'I5'));
    expect(resolveSelection(r, root, lookup)).toEqual([
      { kind: 'lines', path: 'src/widget.ts', startLine: 3, endLine: 5, side: 'RIGHT', text: r.toString() },
    ]);
  });

  it('selection over only deleted rows → side LEFT with old line numbers', () => {
    root.innerHTML = fileHtml('src/widget.ts', WIDGET_ROWS);
    const r = rangeOver(code('src/widget.ts', 'D4'), code('src/widget.ts', 'D5'));
    expect(resolveSelection(r, root, lookup)).toEqual([
      { kind: 'lines', path: 'src/widget.ts', startLine: 4, endLine: 5, side: 'LEFT', text: r.toString() },
    ]);
  });

  it('a single row gives endLine only', () => {
    root.innerHTML = fileHtml('src/widget.ts', WIDGET_ROWS);
    const el = code('src/widget.ts', 'I4');
    const r = rangeOver(el, el);
    expect(resolveSelection(r, root, lookup)).toEqual([
      { kind: 'lines', path: 'src/widget.ts', endLine: 4, side: 'RIGHT', text: 'const b = 20;' },
    ]);
  });

  it('a range ending at the start of the next row does not include that row', () => {
    root.innerHTML = fileHtml('src/widget.ts', WIDGET_ROWS);
    const r = document.createRange();
    r.setStart(code('src/widget.ts', 'D4').firstChild!, 0);
    r.setEnd(root.querySelectorAll('tr')[3].querySelector('td')!.firstChild!, 0);
    expect(resolveSelection(r, root, lookup)).toEqual([
      { kind: 'lines', path: 'src/widget.ts', startLine: 4, endLine: 5, side: 'LEFT', text: r.toString() },
    ]);
  });

  it('selection across two files → two lines ctx, one per data-diff-path', () => {
    root.innerHTML = fileHtml('src/widget.ts', WIDGET_ROWS) + fileHtml('src/gadget.ts', WIDGET_ROWS);
    const r = rangeOver(code('src/widget.ts', 'I5'), code('src/gadget.ts', 'D4'));
    const out = resolveSelection(r, root, lookup);
    // gadget.ts covers N3 (→ RIGHT 5) and D4 (LEFT); RIGHT rows win when mixed.
    expect(out).toEqual([
      { kind: 'lines', path: 'src/widget.ts', endLine: 5, side: 'RIGHT', text: 'const c = 30;' },
      { kind: 'lines', path: 'src/gadget.ts', endLine: 5, side: 'RIGHT', text: expect.any(String) },
    ]);
    const gadgetText = (out[1] as { text: string }).text;
    expect(gadgetText).toContain('const a = 1;');
    expect(gadgetText).toContain('const b = 2;');
    expect(gadgetText).not.toContain('const c = 30;');
    expect(gadgetText).not.toContain('src/gadget.ts');
  });

  it('selection across five files → first 4', () => {
    const paths = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts'];
    root.innerHTML = paths.map((p) => fileHtml(p, WIDGET_ROWS)).join('');
    const r = rangeOver(code('src/a.ts', 'N3'), code('src/e.ts', 'I5'));
    const out = resolveSelection(r, root, lookup);
    expect(out.map((c) => (c as { path: string }).path)).toEqual(paths.slice(0, 4));
    expect(out.every((c) => c.kind === 'lines')).toBe(true);
  });

  it('selection within one comment → comment ctx with url/author/path/line from data attrs and the highlighted text only', () => {
    root.innerHTML =
      `<div class="conversation-message" data-comment-url="https://github.com/acme/widgets/pull/1#r1" ` +
      `data-comment-author="octocat" data-comment-path="src/widget.ts" data-comment-line="12">` +
      `<header><strong>octocat</strong></header><p id="body">Please rename this helper before merging.</p></div>`;
    const text = root.querySelector('#body')!.firstChild!;
    const r = document.createRange();
    r.setStart(text, 7);
    r.setEnd(text, 13);
    expect(resolveSelection(r, root, lookup)).toEqual([
      { kind: 'comment', url: 'https://github.com/acme/widgets/pull/1#r1', author: 'octocat', path: 'src/widget.ts', line: 12, text: 'rename' },
    ]);
  });

  it('comment attrs that are absent resolve to null', () => {
    root.innerHTML = `<div class="thread-message" data-comment-author="octocat"><p id="body">Looks good</p></div>`;
    const r = rangeOver(root.querySelector('#body')!, root.querySelector('#body')!);
    expect(resolveSelection(r, root, lookup)).toEqual([
      { kind: 'comment', url: null, author: 'octocat', path: null, line: null, text: 'Looks good' },
    ]);
  });

  it('a comment inside a diff file resolves as a comment, not lines', () => {
    root.innerHTML = fileHtml('src/widget.ts', WIDGET_ROWS);
    const widget = document.createElement('div');
    widget.innerHTML = `<div class="thread-message" data-comment-author="octocat"><p id="body">Nit</p></div>`;
    root.querySelector('tbody')!.appendChild(widget);
    const r = rangeOver(root.querySelector('#body')!, root.querySelector('#body')!);
    expect(resolveSelection(r, root, lookup)[0].kind).toBe('comment');
  });

  it('selection in PR description → description ctx', () => {
    root.innerHTML = `<section class="pr-description" data-pr-section="description"><div><p id="p">Adds the widget factory.</p></div></section>`;
    const r = rangeOver(root.querySelector('#p')!, root.querySelector('#p')!);
    expect(resolveSelection(r, root, lookup)).toEqual([{ kind: 'description', text: 'Adds the widget factory.' }]);
  });

  it('selection elsewhere in root (e.g. PR header) → text ctx', () => {
    root.innerHTML = `<header class="pr-header"><h2 id="h">Add widget factory</h2></header>`;
    const r = rangeOver(root.querySelector('#h')!, root.querySelector('#h')!);
    expect(resolveSelection(r, root, lookup)).toEqual([{ kind: 'text', text: 'Add widget factory' }]);
  });

  it('whitespace-only or collapsed selection → []', () => {
    root.innerHTML = `<p id="p">hello   world</p>`;
    const t = root.querySelector('#p')!.firstChild!;
    const ws = document.createRange();
    ws.setStart(t, 5);
    ws.setEnd(t, 8);
    expect(resolveSelection(ws, root, lookup)).toEqual([]);
    const collapsed = document.createRange();
    collapsed.setStart(t, 2);
    collapsed.collapse(true);
    expect(resolveSelection(collapsed, root, lookup)).toEqual([]);
  });

  it('selection outside root → []', () => {
    const outside = document.createElement('p');
    outside.textContent = 'chat panel text';
    document.body.appendChild(outside);
    const r = rangeOver(outside, outside);
    expect(resolveSelection(r, root, lookup)).toEqual([]);
  });

  it('text over 4000 chars is truncated with "…[truncated]"', () => {
    root.innerHTML = `<p id="p">${'x'.repeat(4500)}</p>`;
    const r = rangeOver(root.querySelector('#p')!, root.querySelector('#p')!);
    const [ctx] = resolveSelection(r, root, lookup);
    expect(ctx).toEqual({ kind: 'text', text: `${'x'.repeat(4000)}…[truncated]` });
  });
});
