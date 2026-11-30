import { describe, it, expect } from 'vitest';
import { renderDraftHtml } from '../../src/lib/draftHtml.js';
import { findPrColumns, findTrackerTables, prRefsInHtml } from '../../src/lib/decorateIssueHtml.js';

const REPO = { owner: 'acme', repo: 'widgets' };
const el = (html: string) => { const d = document.createElement('div'); d.innerHTML = html; return d; };

describe('renderDraftHtml', () => {
  it('links same-repo and cross-repo refs like GitHub so PR markers find them', () => {
    const html = renderDraftHtml('See #12 and acme/web#53470.', REPO);
    expect(prRefsInHtml(html)).toEqual([
      { owner: 'acme', repo: 'widgets', number: 12 },
      { owner: 'acme', repo: 'web', number: 53470 },
    ]);
    expect(el(html).textContent?.trim()).toBe('See #12 and acme/web#53470.');
  });

  it('leaves refs inside code and existing links alone', () => {
    const html = renderDraftHtml('`#1` and [#2](https://github.com/acme/widgets/pull/2) and color #fff', REPO);
    expect(prRefsInHtml(html)).toEqual([{ owner: 'acme', repo: 'widgets', number: 2 }]);
  });

  it('renders tracker tables so empty PR cells can get Start buttons', () => {
    const md = ['## Project tracker', '', '| # | PR scope | PR |', '|---|---|---|', '| 1.1 | Model | #12 ✅ |', '| 1.2 | API | |'].join('\n');
    const root = el(renderDraftHtml(md, REPO));
    const tables = findTrackerTables(root);
    expect(tables).toHaveLength(1);
    expect(findPrColumns(tables[0].table)).toEqual([2]);
  });
});
