import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { server } from '../msw/server.js';
import { Issues2Tab } from '../../src/components/Issues2Tab.js';

const summary = (number: number, title: string, completed: number, total: number) => ({
  owner: 'acme', repo: 'widgets', number, title,
  url: `https://github.com/acme/widgets/issues/${number}`,
  updatedAt: '2026-01-01T00:00:00Z', completed, total,
});

const tree = (number: number, title: string) => ({
  owner: 'acme', repo: 'widgets', number, title, state: 'open',
  url: `https://github.com/acme/widgets/issues/${number}`, completed: 2, total: 7,
  children: [{
    owner: 'acme', repo: 'widgets', number: number + 100, title: 'Child issue', state: 'open',
    url: '', completed: 0, total: 1,
    children: [{
      owner: 'acme', repo: 'widgets', number: number + 200, title: 'Grandchild issue', state: 'closed',
      url: '', completed: 1, total: 1, children: [],
    }],
  }],
});

beforeEach(() => {
  localStorage.clear();
  server.use(
    http.get('/api/trackers/mine', () => HttpResponse.json({
      trackers: [summary(1, 'Tracker one', 2, 7), summary(2, 'Tracker two', 2, 7)],
    })),
    http.get('/api/trackers/:owner/:repo/:number/tree', ({ params }) =>
      HttpResponse.json(tree(Number(params.number), `Tree ${params.number}`))),
  );
});

describe('Issues2Tab', () => {
  it('renders trackers with progress', async () => {
    render(<Issues2Tab onOpen={vi.fn()} />);
    expect(await screen.findByText('Tracker one')).toBeInTheDocument();
    expect(screen.getByText('Tracker two')).toBeInTheDocument();
    expect(screen.getAllByText('2 of 7')).toHaveLength(2);
  });

  it('refetches the list (skipping the server cache) and open trees when refreshSignal changes', async () => {
    const listQueries: string[] = [];
    let treeCalls = 0;
    let trackers = [summary(1, 'Tracker one', 2, 7)];
    server.use(
      http.get('/api/trackers/mine', ({ request }) => {
        listQueries.push(new URL(request.url).search);
        return HttpResponse.json({ trackers });
      }),
      http.get('/api/trackers/:owner/:repo/:number/tree', ({ params }) => {
        treeCalls++;
        return HttpResponse.json(tree(Number(params.number), `Tree ${params.number}`));
      }),
    );
    const { rerender } = render(<Issues2Tab onOpen={vi.fn()} refreshSignal={0} />);
    await screen.findByText('Tracker one');
    await userEvent.click(screen.getByRole('button', { name: /expand/i }));
    await screen.findByText('Grandchild issue');
    expect(treeCalls).toBe(1);

    trackers = [summary(3, 'Brand new tracker', 0, 2), ...trackers];
    rerender(<Issues2Tab onOpen={vi.fn()} refreshSignal={1} />);
    expect(await screen.findByText('Brand new tracker')).toBeInTheDocument();
    expect(listQueries.at(-1)).toContain('fresh=1');
    await vi.waitFor(() => expect(treeCalls).toBe(2));
  });

  it('expands a tracker to show its sub-issue tree', async () => {
    render(<Issues2Tab onOpen={vi.fn()} />);
    await screen.findByText('Tracker one');
    await userEvent.click(screen.getAllByRole('button', { name: /expand/i })[0]);
    expect(await screen.findByText('Grandchild issue')).toBeInTheDocument();
  });

  it('pins an issue from a pasted URL', async () => {
    render(<Issues2Tab onOpen={vi.fn()} />);
    await screen.findByText('Tracker one');
    await userEvent.type(screen.getByPlaceholderText(/add issue url/i), 'https://github.com/acme/widgets/issues/5');
    await userEvent.click(screen.getByRole('button', { name: /^pin/i }));
    expect(await screen.findByText('Tree 5')).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('connor-review.issues2Pins.v1') ?? '[]'))
      .toEqual([{ owner: 'acme', repo: 'widgets', number: 5 }]);
  });

  it('accepts owner/repo#N shorthand', async () => {
    render(<Issues2Tab onOpen={vi.fn()} />);
    await screen.findByText('Tracker one');
    await userEvent.type(screen.getByPlaceholderText(/add issue url/i), 'acme/widgets#9{enter}');
    expect(await screen.findByText('Tree 9')).toBeInTheDocument();
  });

  it('calls onOpen when a row is clicked', async () => {
    const onOpen = vi.fn();
    render(<Issues2Tab onOpen={onOpen} />);
    await userEvent.click(await screen.findByText('Tracker two'));
    expect(onOpen).toHaveBeenCalledWith({ owner: 'acme', repo: 'widgets', number: 2 });
  });

  it('passes the row root and the clicked node when a tree node is opened', async () => {
    const onOpen = vi.fn();
    render(<Issues2Tab onOpen={onOpen} />);
    await screen.findByText('Tracker one');
    await userEvent.click(screen.getAllByRole('button', { name: /expand/i })[0]);
    await userEvent.click(await screen.findByText('Grandchild issue'));
    expect(onOpen).toHaveBeenCalledWith(
      { owner: 'acme', repo: 'widgets', number: 1 },
      { owner: 'acme', repo: 'widgets', number: 201 },
    );
  });

  it('retries a failed tree load when the row is collapsed and re-expanded', async () => {
    let calls = 0;
    server.use(http.get('/api/trackers/:owner/:repo/:number/tree', ({ params }) => {
      calls += 1;
      return calls === 1
        ? HttpResponse.json({ error: 'boom' }, { status: 500 })
        : HttpResponse.json(tree(Number(params.number), `Tree ${params.number}`));
    }));
    render(<Issues2Tab onOpen={vi.fn()} />);
    await screen.findByText('Tracker one');
    await userEvent.click(screen.getByRole('button', { name: 'Expand Tracker one' }));
    expect(await screen.findByText(/boom|failed|error/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Collapse Tracker one' }));
    await userEvent.click(screen.getByRole('button', { name: 'Expand Tracker one' }));
    expect(await screen.findByText('Grandchild issue')).toBeInTheDocument();
    expect(calls).toBe(2);
  });
});
