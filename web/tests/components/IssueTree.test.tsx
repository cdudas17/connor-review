import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { IssueTree } from '../../src/components/IssueTree.js';
import type { PrStatus, TrackerNode } from '../../src/lib/api.js';

const node = (number: number, title: string, children: TrackerNode[] = []): TrackerNode => ({
  owner: 'acme', repo: 'widgets', number, title, state: 'open', url: '', completed: 0, total: 2, children,
});

const root = node(1, 'Root', [node(2, 'Child')]);

describe('IssueTree', () => {
  it('shows PR refs with a state icon and CI dot from statuses', () => {
    const statuses: Record<string, PrStatus> = {
      'acme/widgets#12': { state: 'merged', ci: 'failure', title: 'Model', url: '' },
    };
    const { container } = render(
      <IssueTree
        root={root}
        selected="acme/widgets#1"
        onSelect={vi.fn()}
        prRefsFor={(n) => (n.number === 1 ? [{ owner: 'acme', repo: 'widgets', number: 12 }, { owner: 'acme', repo: 'widgets', number: 13 }] : [])}
        statuses={statuses}
      />,
    );
    const rows = container.querySelectorAll('.issue-tree-row');
    expect(rows[0].querySelector('.issue-tree-pr-merged')).not.toBeNull();
    expect(rows[0].querySelector('.issue-tree-ci-failure')).not.toBeNull();
    expect(screen.getByText('#12')).toBeInTheDocument();
    // Unknown status: the ref shows without an icon.
    expect(screen.getByText('#13').querySelector('.issue-tree-pr-icon')).toBeNull();
    expect(rows[1].querySelector('.issue-tree-pr')).toBeNull();
  });

  it('shows a spinner on working nodes only', () => {
    render(<IssueTree root={root} selected={null} onSelect={vi.fn()} workingKeys={new Set(['acme/widgets#2'])} />);
    const spinners = screen.getAllByRole('status', { name: /working/i });
    expect(spinners).toHaveLength(1);
    expect(spinners[0].closest('.issue-tree-row')).toHaveTextContent('Child');
  });
});
