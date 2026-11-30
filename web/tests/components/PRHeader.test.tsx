import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { PRHeader } from '../../src/components/PRHeader.js';
import { META_FIXTURE } from '../msw/handlers.js';

const failing = { ...META_FIXTURE, ciStatus: 'FAILURE' as const };
const reviews = { count: 2, files: ['a.rb'], owners: ['@Acme/widgets'], channels: ['#widgets'] };

describe('PRHeader Danger chips', () => {
  it('replaces the red CI badge when Danger approval is the only failure', () => {
    const { container } = render(<PRHeader meta={failing} dangerApproval={{ approvalOnly: true, teams: [], reviewsRequired: reviews }} />);
    expect(screen.getByRole('button', { name: 'Needs 2 reviews' })).toBeInTheDocument();
    expect(container.querySelector('.ci-icon')).toBeNull();
  });

  it('keeps the CI badge alongside the chip when other checks fail too', () => {
    const { container } = render(<PRHeader meta={failing} dangerApproval={{ approvalOnly: false, teams: [], reviewsRequired: reviews }} />);
    expect(screen.getByRole('button', { name: 'Needs 2 reviews' })).toBeInTheDocument();
    expect(container.querySelector('.ci-icon')).not.toBeNull();
  });
});
