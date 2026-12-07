import { describe, it, expect } from 'vitest';
import { parsePRUrl, parsePRUrls } from '../../src/lib/parsePRUrl.js';

describe('parsePRUrl', () => {
  it('parses a canonical PR URL', () => {
    expect(parsePRUrl('https://github.com/acme/monorepo/pull/341597')).toEqual({
      owner: 'acme', repo: 'monorepo', number: 341597,
    });
  });
  it('parses with trailing slash', () => {
    expect(parsePRUrl('https://github.com/acme/monorepo/pull/341597/')).toEqual({
      owner: 'acme', repo: 'monorepo', number: 341597,
    });
  });
  it('parses with /files suffix', () => {
    expect(parsePRUrl('https://github.com/acme/monorepo/pull/341597/files')).toEqual({
      owner: 'acme', repo: 'monorepo', number: 341597,
    });
  });
  it('parses with hash anchor', () => {
    expect(parsePRUrl('https://github.com/acme/monorepo/pull/341597#discussion_r123')).toEqual({
      owner: 'acme', repo: 'monorepo', number: 341597,
    });
  });
  it('returns null for an issue URL', () => {
    expect(parsePRUrl('https://github.com/acme/monorepo/issues/1')).toBeNull();
  });
  it('returns null for a non-github URL', () => {
    expect(parsePRUrl('https://gitlab.com/acme/monorepo/pull/1')).toBeNull();
  });
  it('returns null for malformed input', () => {
    expect(parsePRUrl('not a url')).toBeNull();
  });
});

describe('parsePRUrls', () => {
  it('returns empty result for empty input', () => {
    expect(parsePRUrls('')).toEqual({ prs: [], invalidCount: 0, resolvedViaDefault: 0 });
    expect(parsePRUrls('   \n\t  ')).toEqual({ prs: [], invalidCount: 0, resolvedViaDefault: 0 });
  });

  it('parses a single URL', () => {
    const result = parsePRUrls('https://github.com/acme/monorepo/pull/1');
    expect(result.prs).toEqual([{ owner: 'acme', repo: 'monorepo', number: 1 }]);
    expect(result.invalidCount).toBe(0);
  });

  it('parses multiple URLs separated by spaces', () => {
    const result = parsePRUrls('https://github.com/a/b/pull/1 https://github.com/a/b/pull/2');
    expect(result.prs).toHaveLength(2);
    expect(result.prs.map((p) => p.number)).toEqual([1, 2]);
  });

  it('parses multiple URLs separated by newlines', () => {
    const input = `https://github.com/acme/monorepo/pull/1
https://github.com/acme/monorepo/pull/2
https://github.com/acme/monorepo/pull/3`;
    const result = parsePRUrls(input);
    expect(result.prs).toHaveLength(3);
    expect(result.invalidCount).toBe(0);
  });

  it('parses URLs separated by mixed whitespace (spaces, tabs, newlines)', () => {
    const input = 'https://github.com/a/b/pull/1\n\thttps://github.com/a/b/pull/2   https://github.com/a/b/pull/3';
    const result = parsePRUrls(input);
    expect(result.prs).toHaveLength(3);
  });

  it('drops invalid URLs and counts them', () => {
    // Only tokens that CLAIM to be URLs (contain `://`) count as invalid —
    // bare prose ("not-a-url") is ignored silently so pasting a message
    // with descriptions around each URL doesn't inflate the "ignored" tally.
    const input = 'https://github.com/a/b/pull/1\nhttps://google.com/not-a-pr\nhttps://github.com/a/b/pull/2';
    const result = parsePRUrls(input);
    expect(result.prs).toHaveLength(2);
    expect(result.invalidCount).toBe(1);
  });

  it('dedupes identical PR URLs in input', () => {
    const input = 'https://github.com/a/b/pull/1\nhttps://github.com/a/b/pull/1';
    const result = parsePRUrls(input);
    expect(result.prs).toHaveLength(1);
  });

  it('extracts PR URLs from a message with prose descriptions', () => {
    const input = [
      'Couple more:',
      'https://github.com/acme/web/pull/36305/changes?w=1 (this is similar to the last)',
      'https://github.com/acme/web/pull/36284 (blocking new apollo FE generation)',
      'https://github.com/acme/web/pull/36284 LLM one to review prs.',
    ].join('\n');
    const result = parsePRUrls(input);
    expect(result.prs.map((p) => p.number).sort()).toEqual([36284, 36305]);
    expect(result.invalidCount).toBe(0);
  });

  it('resolves bare #N refs against a defaultRepo when no repo is named', () => {
    const input = [
      'Circling back on 5 PRs from this migration effort touching code your team owns (@acme/platform):',
      '#34354 — DeleteTemplateTaskModal off Component-Library Formik wrapper',
      '#35161 — settings_tab (app-people)',
      '#35460 — fifteen_five company_survey page-admin',
      '#35463 — EnterApiKeyForm',
      '#35466 — fifteen_five update_settings page-admin',
    ].join('\n');
    const result = parsePRUrls(input, { defaultRepo: { owner: 'acme', repo: 'web' } });
    expect(result.prs.map((p) => p.number).sort((a, b) => a - b)).toEqual([34354, 35161, 35460, 35463, 35466]);
    expect(result.prs.every((p) => p.owner === 'acme' && p.repo === 'web')).toBe(true);
    // The `@acme/platform` team ping must NOT be treated as a repo mention.
    expect(result.prs.some((p) => p.repo === 'platform')).toBe(false);
  });

  it('parses `owner/repo#N` shorthand', () => {
    const input = 'Please review acme/web#12345 and acme/monorepo#67890';
    const result = parsePRUrls(input);
    expect(result.prs).toEqual([
      { owner: 'acme', repo: 'web', number: 12345 },
      { owner: 'acme', repo: 'monorepo', number: 67890 },
    ]);
  });

  it('attributes a bare #N to the most recent repo mention when multiple appear', () => {
    const input = 'In acme/web check #100. And in acme/monorepo check #200 too.';
    const result = parsePRUrls(input);
    expect(result.prs).toEqual([
      { owner: 'acme', repo: 'web', number: 100 },
      { owner: 'acme', repo: 'monorepo', number: 200 },
    ]);
  });

  it('does not re-add a `repo #N` link label in the default repo when its URL is pasted', () => {
    const input = [
      'Alert on backend errors (alerts-gitops #1372 (https://github.com/acme/alerts-gitops/pull/1372))',
      'Fix logging (ruby-foundation#5737 (https://github.com/acme/ruby-foundation/pull/5737))',
      'Unrelated follow-up #99',
    ].join('\n');
    const result = parsePRUrls(input, { defaultRepo: { owner: 'acme', repo: 'monorepo' } });
    expect(result.prs).toEqual([
      { owner: 'acme', repo: 'alerts-gitops', number: 1372 },
      { owner: 'acme', repo: 'ruby-foundation', number: 5737 },
      { owner: 'acme', repo: 'monorepo', number: 99 },
    ]);
  });
});
