import { describe, it, expect } from 'vitest';
import { mergeHtmlPRLinks } from '../../src/lib/pasteHtmlLinks.js';
import { parsePRUrls } from '../../src/lib/parsePRUrl.js';

describe('mergeHtmlPRLinks', () => {
  it('splices PR hrefs in after their link text', () => {
    const plain = 'Can you look at this one and that one?';
    const html =
      'Can you look at <a href="https://github.com/acme/web/pull/1">this one</a> and ' +
      '<a href="https://github.com/acme/web/pull/2">that one</a>?';
    expect(mergeHtmlPRLinks(plain, html)).toBe(
      'Can you look at this one (https://github.com/acme/web/pull/1) and that one (https://github.com/acme/web/pull/2)?',
    );
  });

  it('produces text the PR parser picks up', () => {
    const plain = 'review pls';
    const html = '<a href="https://github.com/acme/web/pull/7">review pls</a>';
    expect(parsePRUrls(mergeHtmlPRLinks(plain, html)).prs).toEqual([{ owner: 'acme', repo: 'web', number: 7 }]);
  });

  it('handles repeated link text by advancing through the plain text', () => {
    const plain = 'PR and PR';
    const html =
      '<a href="https://github.com/a/b/pull/1">PR</a> and <a href="https://github.com/a/b/pull/2">PR</a>';
    expect(mergeHtmlPRLinks(plain, html)).toBe(
      'PR (https://github.com/a/b/pull/1) and PR (https://github.com/a/b/pull/2)',
    );
  });

  it('appends links whose text is not in the plain text', () => {
    const html = '<a href="https://github.com/a/b/pull/3"><img alt=""></a>';
    expect(mergeHtmlPRLinks('hello ', html)).toBe('hello\nhttps://github.com/a/b/pull/3');
    expect(mergeHtmlPRLinks('', html)).toBe('https://github.com/a/b/pull/3');
  });

  it('leaves the text alone when the URL is already visible', () => {
    const url = 'https://github.com/a/b/pull/4';
    expect(mergeHtmlPRLinks(url, `<a href="${url}">${url}</a>`)).toBe(url);
  });

  it('ignores non-PR links and empty html', () => {
    expect(mergeHtmlPRLinks('docs', '<a href="https://example.com">docs</a>')).toBe('docs');
    expect(mergeHtmlPRLinks('x', '')).toBe('x');
  });
});
