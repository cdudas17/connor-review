import { describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { server } from '../msw/server.js';
import userEvent from '@testing-library/user-event';
import { PRList } from '../../src/components/PRList.js';
import type { TrackedPR } from '../../src/types.js';

const PRS: TrackedPR[] = [
  { owner: 'a', repo: 'b', number: 1, title: 'First', authorLogin: 'alice', status: 'untouched', ghStatus: 'open', ciStatus: 'SUCCESS', ciUrl: null, labels: [], createdAt: '2026-02-25T00:00:00Z', addedAt: 1 },
  { owner: 'a', repo: 'b', number: 2, title: 'Second', authorLogin: 'bob', status: 'reviewed', ghStatus: 'open', ciStatus: 'PENDING', ciUrl: 'https://buildkite.com/acme/monorepo/builds/1', labels: [{ name: 'Needs initial human review', color: 'ededed' }], createdAt: null, addedAt: 2 },
  { owner: 'a', repo: 'b', number: 3, title: 'Third', authorLogin: 'carol', status: 'approved', ghStatus: 'merged', ciStatus: 'SUCCESS', ciUrl: null, labels: [], createdAt: null, addedAt: 3 },
];

describe('PRList', () => {
  it('renders all PRs in `all` mode', () => {
    render(<PRList prs={PRS} mode="all" onOpen={() => {}} />);
    expect(screen.getByText('First')).toBeInTheDocument();
    expect(screen.getByText('Second')).toBeInTheDocument();
    expect(screen.getByText('Third')).toBeInTheDocument();
  });

  it('hides reviewed and approved PRs in `untouched-only`', () => {
    render(<PRList prs={PRS} mode="untouched-only" onOpen={() => {}} />);
    expect(screen.getByText('First')).toBeInTheDocument();
    expect(screen.queryByText('Second')).not.toBeInTheDocument();
    expect(screen.queryByText('Third')).not.toBeInTheDocument();
  });

  it('calls onOpen with identity on row click', async () => {
    const onOpen = vi.fn();
    render(<PRList prs={PRS} mode="all" onOpen={onOpen} />);
    await userEvent.click(screen.getByText('Second'));
    expect(onOpen).toHaveBeenCalledWith({ owner: 'a', repo: 'b', number: 2 });
  });

  it('shows empty state when filtered list is empty', () => {
    render(<PRList prs={[]} mode="all" onOpen={() => {}} />);
    expect(screen.getByText(/no prs/i)).toBeInTheDocument();
  });

  it('shows Danger team-approval chips on failing rows; clicking one copies the Slack channel', async () => {
    const asked: Array<{ refs: Array<{ number: number }> }> = [];
    server.use(http.post('/api/pulls/danger-approvals', async ({ request }) => {
      asked.push(await request.json() as { refs: Array<{ number: number }> });
      return HttpResponse.json({ approvals: {
        'a/b#4': { approvalOnly: true, teams: [{ name: 'Widgets', githubTeam: '@Acme/widgets', slackChannel: '#widgets-reviews', files: ['w.rb'] }] },
        'a/b#5': { approvalOnly: false, teams: [{ name: 'Billing', githubTeam: '@Acme/billing', slackChannel: '#billing', files: ['i.rb'] }] },
      } });
    }));
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const onOpen = vi.fn();
    const failing = (number: number, title: string): TrackedPR => ({ ...PRS[0], number, title, ciStatus: 'FAILURE' });
    render(<PRList prs={[...PRS, failing(4, 'Fourth'), failing(5, 'Fifth')]} mode="all" onOpen={onOpen} />);

    const chip = await screen.findByRole('button', { name: /Needs Widgets approval/ });
    expect(asked[0].refs.map((r) => r.number)).toEqual([4, 5]);
    const row4 = chip.closest('li, tr, [role="row"], .pr-row') as HTMLElement;
    expect(row4.querySelector('.ci-icon')).toBeNull();
    const row5 = screen.getByRole('button', { name: /Needs Billing approval/ }).closest('li, tr, [role="row"], .pr-row') as HTMLElement;
    expect(row5.querySelector('.ci-icon')).not.toBeNull();

    await userEvent.click(chip);
    expect(writeText).toHaveBeenCalledWith('#widgets-reviews');
    expect(onOpen).not.toHaveBeenCalled();
    expect(await within(row4).findByText(/Copied/)).toBeInTheDocument();
  });
  it('shows a "Needs N reviews" chip in place of the red CI badge', async () => {
    server.use(http.post('/api/pulls/danger-approvals', () => HttpResponse.json({ approvals: {
      'a/b#6': { approvalOnly: true, teams: [], reviewsRequired: { count: 2, files: ['r.rb'], owners: ['@Acme/widgets'], channels: ['#widgets'] } },
    } })));
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<PRList prs={[{ ...PRS[0], number: 6, title: 'Sixth', ciStatus: 'FAILURE' }]} mode="all" onOpen={vi.fn()} />);

    const chip = await screen.findByRole('button', { name: 'Needs 2 reviews' });
    const row = chip.closest('li, tr, [role="row"], .pr-row') as HTMLElement;
    expect(row.querySelector('.ci-icon')).toBeNull();
    await userEvent.click(chip);
    expect(writeText).toHaveBeenCalledWith('#widgets');
  });
});
