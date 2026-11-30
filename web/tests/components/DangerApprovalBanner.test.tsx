import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DangerApprovalBanner } from '../../src/components/DangerApprovalBanner.js';

const approval = {
  approvalOnly: false,
  teams: [
    { name: 'Widgets', githubTeam: '@Acme/widgets', slackChannel: '#widgets-reviews', files: ['a.rb', 'b.rb'] },
    { name: 'Billing', githubTeam: '@Acme/billing', slackChannel: '#billing', files: ['c.rb'] },
  ],
};

describe('DangerApprovalBanner', () => {
  it('lists each team; the channel copies its name and the button copies a request per channel', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<DangerApprovalBanner approval={approval} prTitle="Remove widgets" prUrl="https://github.com/acme/app/pull/9" />);

    expect(screen.getByText('@Acme/widgets')).toBeInTheDocument();
    expect(screen.getByText('2 protected files')).toBeInTheDocument();
    expect(screen.getByText('Other checks are failing too.')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '#widgets-reviews' }));
    expect(writeText).toHaveBeenLastCalledWith('#widgets-reviews');
    expect(await screen.findByRole('button', { name: 'Copied #widgets-reviews' })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Copy review request' }));
    expect(writeText).toHaveBeenLastCalledWith([
      '#widgets-reviews: Could someone from Widgets review Remove widgets https://github.com/acme/app/pull/9? Danger needs an approval from @Acme/widgets for 2 protected files.',
      '#billing: Could someone from Billing review Remove widgets https://github.com/acme/app/pull/9? Danger needs an approval from @Acme/billing for 1 protected file.',
    ].join('\n'));
  });

  it('shows a reviewer count for the per-reviewer team format and names the team in the request', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const byReviewer = { approvalOnly: true, teams: [{ name: 'Widgets', reviewers: ['@alice-acme', '@bob-acme'], slackChannel: '#widgets-eng', files: ['a.rb'] }] };
    render(<DangerApprovalBanner approval={byReviewer} prTitle="Remove widgets" prUrl="https://github.com/acme/app/pull/9" />);

    expect(screen.getByText('2 reviewers')).toHaveAttribute('title', '@alice-acme, @bob-acme');
    await userEvent.click(screen.getByRole('button', { name: 'Copy review request' }));
    expect(writeText).toHaveBeenLastCalledWith(
      '#widgets-eng: Could someone from Widgets review Remove widgets https://github.com/acme/app/pull/9? Danger needs an approval from a Widgets reviewer for 1 protected file.',
    );
  });

  it('shows the "needs N reviews" card with owners, channels and files', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const reviews = { approvalOnly: true, teams: [], reviewsRequired: { count: 2, files: ['a.rb'], owners: ['@Acme/widgets'], channels: ['#widgets'] } };
    render(<DangerApprovalBanner approval={reviews} prTitle="Reap tasks" prUrl="https://github.com/acme/app/pull/9" />);

    expect(screen.getByText(/Needs 2 approving reviews/)).toBeInTheDocument();
    expect(screen.queryByText(/Waiting on owning-team approval/)).toBeNull();
    expect(screen.getByText('@Acme/widgets')).toBeInTheDocument();
    expect(screen.getByText('1 protected file')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Copy review request' }));
    expect(writeText).toHaveBeenLastCalledWith('Could I get a review on Reap tasks https://github.com/acme/app/pull/9? Danger needs 2 approving reviews for 1 protected file.');
  });
});
