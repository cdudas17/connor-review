import { renderMarkdown } from './markdown.js';

const REF = /(^|[^\w/#&])(?:([A-Za-z0-9][\w.-]*)\/([\w.-]+))?#(\d+)\b/g;

/** Renders a local draft body like GitHub would, linking `#N` / `owner/repo#N` refs the way
 * GitHub's bodyHTML does so live PR markers and Start buttons work on drafts too. Refs are
 * linked as `/pull/N`; ones that are really issues simply get no PR status. */
export function renderDraftHtml(markdown: string, repo: { owner: string; repo: string }): string {
  const html = renderMarkdown(markdown);
  if (!html) return '';
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  const texts: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (!(n.parentElement?.closest('a, code, pre'))) texts.push(n as Text);
  }
  for (const text of texts) {
    const value = text.data;
    REF.lastIndex = 0;
    if (!REF.test(value)) continue;
    REF.lastIndex = 0;
    const frag = doc.createDocumentFragment();
    let last = 0;
    for (const m of value.matchAll(REF)) {
      const start = m.index! + m[1].length;
      frag.append(value.slice(last, start));
      const owner = m[2] ?? repo.owner;
      const name = m[3] ?? repo.repo;
      const a = doc.createElement('a');
      a.href = `https://github.com/${owner}/${name}/pull/${m[4]}`;
      a.className = 'issue-link';
      a.setAttribute('data-hovercard-type', 'pull_request');
      a.textContent = value.slice(start, m.index! + m[0].length);
      frag.append(a);
      last = m.index! + m[0].length;
    }
    frag.append(value.slice(last));
    text.replaceWith(frag);
  }
  return doc.body.innerHTML;
}
