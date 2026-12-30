import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../src/lib/ghExec.js', () => {
  const ghExec = vi.fn();
  class GhCliError extends Error {
    constructor(public code: string, message: string, public stderr: string, public stdout?: string) { super(message); }
  }
  return { ghExec, GhCliError };
});

import { ghExec } from '../../src/lib/ghExec.js';
import { __resetDangerCache, fetchDangerApprovals, parseDangerComment } from '../../src/lib/dangerApproval.js';

const mockedGh = ghExec as unknown as ReturnType<typeof vi.fn>;

function team(name: string, gh: string, slack: string, files: string[]) {
  return `<li><b>${name}</b><br /><i>GitHub: ${gh}<br />Slack: ${slack}</i><ul>${files.map((f) => `<li>${f}</li>`).join('\n')}</ul></li>`;
}

function dangerComment(errors: string[], teams = '', warnings = '') {
  const rows = errors.map((e, i) => `<tr><td>:no_entry_sign:</td><td data-sticky="false"><b>${e}</b><br />
A member of the owning team(s) must approve this Pull Request.</p>${i === 0 ? `<ul>${teams}</ul>` : ''}</td></tr>`).join('');
  const warn = warnings ? `<table><thead><tr><th data-danger-table="true" data-kind="Warning">1 Warning</th></tr></thead><tbody><tr><td data-sticky="false"><b>${warnings}</b></td></tr></tbody></table>` : '';
  return `<!--\n  ${errors.length} Error\n-->\n<table>\n<thead><tr><th width="50"></th><th width="100%" data-danger-table="true" data-kind="Error">${errors.length} Error</th></tr></thead>\n<tbody>${rows}</tbody>\n</table>${warn}`;
}

const WIDGETS = team('Widgets &amp; Gadgets', '@Acme/widgets', '#widgets-reviews', ['app/models/widget.rb', 'app/models/gadget.rb']);
const BILLING = team('Billing', '@Acme/billing', '#billing-code-reviews', ['app/models/invoice.rb']);
const PROTECTED = 'You are modifying protected files.';

describe('parseDangerComment', () => {
  it('reads the per-reviewer team format (Reviewers: list instead of a GitHub team)', () => {
    const t = `<li><b>Widgets</b><br /><i>Reviewers: @alice-acme, @bob-acme<br />Slack: #widgets-eng</i><ul><li>app/models/widget.rb</li>
<li>app/models/gadget.rb</li></ul></li>`;
    const body = dangerComment([PROTECTED], t) + '\n\n<p><b>Approval not counting?</b> The reviewer must be in the owning team\'s <code>members:</code> list.</td>';
    expect(parseDangerComment(body)).toEqual({
      teams: [{ name: 'Widgets', reviewers: ['@alice-acme', '@bob-acme'], slackChannel: '#widgets-eng', files: ['app/models/widget.rb', 'app/models/gadget.rb'] }],
      otherErrors: 0,
    });
  });

  it('reads teams that list both a GitHub team and reviewers without `@`', () => {
    const t = `<li><b>Widgets</b><br /><i>GitHub: @Acme/widgets<br />Reviewers: alice-acme, BobAcme<br />Slack: #widgets-eng</i><ul><li>app/models/widget.rb</li></ul></li>`;
    expect(parseDangerComment(dangerComment([PROTECTED], t))).toEqual({
      teams: [{ name: 'Widgets', githubTeam: '@Acme/widgets', reviewers: ['@alice-acme', '@BobAcme'], slackChannel: '#widgets-eng', files: ['app/models/widget.rb'] }],
      otherErrors: 0,
    });
  });

  it('reads every owning team with its GitHub team, Slack channel and files', () => {
    expect(parseDangerComment(dangerComment([PROTECTED], WIDGETS + BILLING))).toEqual({
      teams: [
        { name: 'Widgets & Gadgets', githubTeam: '@Acme/widgets', slackChannel: '#widgets-reviews', files: ['app/models/widget.rb', 'app/models/gadget.rb'] },
        { name: 'Billing', githubTeam: '@Acme/billing', slackChannel: '#billing-code-reviews', files: ['app/models/invoice.rb'] },
      ],
      otherErrors: 0,
    });
  });

  it('counts other Danger errors but ignores warnings', () => {
    expect(parseDangerComment(dangerComment([PROTECTED, 'Add a changelog entry.'], WIDGETS, 'Big PR'))?.otherErrors).toBe(1);
    expect(parseDangerComment(dangerComment([PROTECTED], WIDGETS, 'Big PR'))?.otherErrors).toBe(0);
  });

  it('reads the "N approving reviews required" error with its files, owners and channels', () => {
    const row = `<td data-sticky="false"><h1>2 approving reviews required to merge this PR</h1>

<p>This PR modifies these protected files, where changes can ripple across the codebase:</p>
<ul>
  <li>lib/widgets/reaper.rb</li>
<li>lib/widgets/ledger.rb</li>
</ul>

<h3>To unblock</h3>
<ol>
  <li><b>Ask your team for two reviews.</b> The owning team is not required to approve.</li>
  <li>Re-run this Danger build.</li>
</ol>

<p><em>These files are owned by <a href="https://github.com/orgs/Acme/teams/widgets">@Acme/widgets</a> and <a href="https://github.com/orgs/Acme/teams/gadgets">@Acme/gadgets</a>. If you're stuck after following these steps (or if you specifically need review from the owning team), reach out in #widgets or #gadgets-help.</em></p></td>`;
    const body = `<table><thead><tr><th data-danger-table="true" data-kind="Error">1 Error</th></tr></thead><tbody><tr><td>:no_entry_sign:</td>${row}</tr></tbody></table>`;
    expect(parseDangerComment(body)).toEqual({
      teams: [],
      reviewsRequired: {
        count: 2,
        files: ['lib/widgets/reaper.rb', 'lib/widgets/ledger.rb'],
        owners: ['@Acme/widgets', '@Acme/gadgets'],
        channels: ['#widgets', '#gadgets-help'],
      },
      otherErrors: 0,
    });
  });

  it('returns null for non-Danger comments and Danger comments without the approval error', () => {
    expect(parseDangerComment('LGTM')).toBeNull();
    expect(parseDangerComment(dangerComment(['Add a changelog entry.']))).toBeNull();
  });
});

const check = (name: string, conclusion: string) => ({ __typename: 'CheckRun', name, status: 'COMPLETED', conclusion });
function prNode(checks: unknown[], comments: string[]) {
  return { commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: checks } } } }] }, comments: { nodes: comments.map((body) => ({ body })) } };
}

describe('fetchDangerApprovals', () => {
  beforeEach(() => { mockedGh.mockReset(); __resetDangerCache(); });

  it('reports teams only while the danger check fails, and whether it is the only failure', async () => {
    const blocked = dangerComment([PROTECTED], WIDGETS);
    mockedGh.mockResolvedValueOnce(JSON.stringify({ data: {
      r0: { p0: prNode([check('danger/danger', 'FAILURE'), check('buildkite/app', 'SUCCESS')], ['old', blocked]) },
      r1: { p1: prNode([check('danger/danger', 'FAILURE'), check('buildkite/app', 'FAILURE')], [blocked]) },
      r2: { p2: prNode([check('danger/danger', 'SUCCESS')], [blocked]) },
    } }));
    const refs = [1, 2, 3].map((number) => ({ owner: 'Acme', repo: 'App', number }));
    const out = await fetchDangerApprovals(refs);
    expect(Object.keys(out)).toEqual(['acme/app#1', 'acme/app#2']);
    expect(out['acme/app#1']).toMatchObject({ approvalOnly: true, teams: [{ slackChannel: '#widgets-reviews' }] });
    expect(out['acme/app#2'].approvalOnly).toBe(false);

    await fetchDangerApprovals(refs);
    expect(mockedGh).toHaveBeenCalledTimes(1);
  });

  it('uses the newest Danger comment as the verdict', async () => {
    mockedGh.mockResolvedValueOnce(JSON.stringify({ data: {
      r0: { p0: prNode([check('danger/danger', 'FAILURE')], [dangerComment([PROTECTED], WIDGETS), dangerComment(['Add a changelog entry.'])]) },
    } }));
    expect(await fetchDangerApprovals([{ owner: 'Acme', repo: 'App', number: 1 }])).toEqual({});
  });
});
