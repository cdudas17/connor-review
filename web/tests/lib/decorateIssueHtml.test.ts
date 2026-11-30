import { describe, it, expect, vi } from 'vitest';
import {
  decoratePrLinks, findPrColumns, findTrackerTables, prRefsInHtml,
} from '../../src/lib/decorateIssueHtml.js';
import type { PrStatus } from '../../src/lib/api.js';

const prLink = (owner: string, repo: string, n: number, text = `#${n}`) =>
  `<a class="issue-link js-issue-link" data-hovercard-type="pull_request" href="https://github.com/${owner}/${repo}/pull/${n}">${text}</a>`;

function mount(html: string): HTMLElement {
  const el = document.createElement('div');
  el.innerHTML = html;
  document.body.appendChild(el);
  return el;
}

const status = (state: PrStatus['state'], ci: PrStatus['ci'] = null): PrStatus =>
  ({ state, ci, title: 'T', url: 'u' });

function table(headers: string[], rows: string[][]): string {
  return `<table><thead><tr>${headers.map((h) => `<th>${h}</th>`).join('')}</tr></thead>`
    + `<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
}

const STEP_HEADERS = [
  'Mutation', 'Subgraph', 'Owner', 'Employee id arg(s)',
  '1. Add member id', '2. Frontend', '3. Require member id', '4. Remove employee id',
];
const STEP_ROWS = [
  ['<code>updateEmployee</code>', 'billing', 'alice', '<code>employeeId</code>',
    'done (<code>companyMemberUuid</code> exists; old arg deprecated)',
    'callers already on member ids; mock fix 📝 <a href="https://github.com/acme/web/pull/53470">acme/web#53470</a>',
    '', ''],
  ['<code>terminateEmployee</code>', 'hr', 'bob', '<code>id</code>',
    'done (arg added in schema)', '', '', ''],
];

describe('decoratePrLinks', () => {
  it('adds a merged marker after the link and leaves the link text unchanged', () => {
    const root = mount(`<p>${prLink('o', 'r', 12)} ✅ merged</p>`);
    decoratePrLinks(root, { 'o/r#12': status('merged', 'success') }, vi.fn());
    const link = root.querySelector('a')!;
    expect(link.textContent).toBe('#12');
    const marker = link.nextElementSibling as HTMLElement;
    expect(marker.classList.contains('pr-live')).toBe(true);
    expect(marker.querySelector('.pr-live-merged')).not.toBeNull();
    expect(marker.querySelector('.pr-live-ci-success')).not.toBeNull();
    // The original hand-typed emoji stays exactly as written.
    expect(root.querySelector('p')!.textContent).toContain('#12');
    expect(root.querySelector('p')!.textContent).toContain('✅ merged');
  });

  it('resolves cross-repo links from the href', () => {
    const root = mount(`<p>${prLink('acme', 'web', 53470, 'acme/web#53470')}</p>`);
    decoratePrLinks(root, { 'acme/web#53470': status('draft') }, vi.fn());
    expect(root.querySelector('.pr-live .pr-live-draft')).not.toBeNull();
    expect(root.querySelector('a')!.textContent).toBe('acme/web#53470');
  });

  it('decorates plain /pull/ links too', () => {
    const root = mount('<p><a href="https://github.com/a/b/pull/9">https://github.com/a/b/pull/9</a></p>');
    decoratePrLinks(root, { 'a/b#9': status('open') }, vi.fn());
    expect(root.querySelector('.pr-live .pr-live-open')).not.toBeNull();
  });

  it('routes link clicks to onOpen and cleans up', () => {
    const onOpen = vi.fn();
    const root = mount(`<p>${prLink('o', 'r', 3)}</p>`);
    const cleanup = decoratePrLinks(root, { 'o/r#3': status('closed') }, onOpen);
    const ev = new MouseEvent('click', { bubbles: true, cancelable: true });
    root.querySelector('a')!.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(onOpen).toHaveBeenCalledWith({ owner: 'o', repo: 'r', number: 3 });

    cleanup();
    expect(root.querySelector('.pr-live')).toBeNull();
    root.addEventListener('click', (e) => e.preventDefault()); // jsdom can't navigate
    root.querySelector('a')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('adds no marker while the status is unknown', () => {
    const root = mount(`<p>${prLink('o', 'r', 4)}</p>`);
    decoratePrLinks(root, {}, vi.fn());
    expect(root.querySelector('.pr-live')).toBeNull();
  });
});

describe('prRefsInHtml', () => {
  it('extracts deduped refs from PR hrefs in document order', () => {
    const html = `${prLink('o', 'r', 2)} ${prLink('x', 'y', 5, 'x/y#5')} ${prLink('o', 'r', 2)} <a href="https://github.com/o/r/issues/8">#8</a>`;
    expect(prRefsInHtml(html)).toEqual([
      { owner: 'o', repo: 'r', number: 2 },
      { owner: 'x', repo: 'y', number: 5 },
    ]);
  });
});

describe('findPrColumns', () => {
  it('finds an all-empty PR column by its header', () => {
    const root = mount(table(['#', 'PR scope', 'PR'], [
      ['1', 'Add the model', ''],
      ['2', 'Wire the API', ''],
    ]));
    expect(findPrColumns(root.querySelector('table')!)).toEqual([2]);
  });

  it('finds the numbered step columns of the real 8-column step table', () => {
    const root = mount(table(STEP_HEADERS, STEP_ROWS));
    expect(findPrColumns(root.querySelector('table')!)).toEqual([4, 5, 6, 7]);
  });

  it('finds a PR column beside an Item column', () => {
    const root = mount(table(['#', 'Item', 'Web PR', 'Notes'], [
      ['1', 'Rename the arg', '', 'needs design review'],
    ]));
    expect(findPrColumns(root.querySelector('table')!)).toEqual([2]);
  });

  it('includes a column with an unmatched header when a cell holds a PR link', () => {
    const root = mount(table(['Step', 'Link'], [['a', prLink('o', 'r', 7)]]));
    expect(findPrColumns(root.querySelector('table')!)).toEqual([1]);
  });
});

describe('findTrackerTables', () => {
  it('returns tables inside the tracker section with document-wide indexes', () => {
    const root = mount([
      '<h2>Plan</h2>', table(['a'], [['1']]),
      '<div class="markdown-heading"><h2>PR tracker</h2></div>', '<p>intro</p>',
      table(['PR'], [['']]), table(['PR'], [['']]),
      '<h2>Notes</h2>', table(['b'], [['2']]),
    ].join(''));
    const found = findTrackerTables(root);
    expect(found.map((f) => f.tableIndex)).toEqual([1, 2]);
    expect(found[0].table).toBe(root.querySelectorAll('table')[1]);
  });

  it('returns nothing without a tracker heading', () => {
    const root = mount(`<h2>Plan</h2>${table(['PR'], [['']])}`);
    expect(findTrackerTables(root)).toEqual([]);
  });
});
