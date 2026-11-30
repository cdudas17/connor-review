import { parsePRUrl } from './parsePRUrl.js';

/**
 * Rich-text pastes (e.g. Slack) drop hrefs from `text/plain`. Recovers GitHub PR
 * hrefs from `text/html` and inserts each after its link text in `plain`; links
 * whose text isn't found are appended on new lines. Returns `plain` if unchanged.
 */
export function mergeHtmlPRLinks(plain: string, html: string): string {
  if (!html) return plain;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const anchors = Array.from(doc.querySelectorAll('a[href]'));

  let out = plain;
  let cursor = 0;
  const unplaced: string[] = [];
  const seen = new Set<string>();

  for (const a of anchors) {
    const href = a.getAttribute('href')?.trim() ?? '';
    if (!parsePRUrl(href) || seen.has(href)) continue;
    seen.add(href);
    if (out.includes(href)) continue;

    const text = (a.textContent ?? '').trim();
    const at = text ? out.indexOf(text, cursor) : -1;
    if (at === -1) {
      unplaced.push(href);
      continue;
    }
    const insertAt = at + text.length;
    const insertion = ` (${href})`;
    out = out.slice(0, insertAt) + insertion + out.slice(insertAt);
    cursor = insertAt + insertion.length;
  }

  if (unplaced.length > 0) out = [out.replace(/\s+$/, ''), ...unplaced].filter(Boolean).join('\n');
  return out;
}
