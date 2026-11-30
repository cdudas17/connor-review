import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { server } from '../msw/server.js';
import { IssueWorkspace } from '../../src/components/IssueWorkspace.js';
import { GitHubIssueView } from '../../src/components/GitHubIssueView.js';
import { usePRChat, ISSUE_CHAT_STORAGE_KEY } from '../../src/hooks/usePRChat.js';
import type { IssueDetail } from '../../src/hooks/useIssueDetails.js';
import type { PrRef, WorkJob, WorkJobEvent } from '../../src/lib/api.js';
import { APP_CONFIG } from '../../src/config.js';

const prLink = (n: number) =>
  `<a class="issue-link js-issue-link" data-hovercard-type="pull_request" href="https://github.com/acme/widgets/pull/${n}">#${n}</a>`;

const trackerTable = (filled: string) =>
  '<table><thead><tr><th>#</th><th>PR scope</th><th>PR</th></tr></thead>'
  + `<tbody><tr><td>1</td><td>Model</td><td>${filled}</td></tr><tr><td>2</td><td>API</td><td></td></tr></tbody></table>`;

function detail(number: number, title: string, over: Partial<IssueDetail> = {}): IssueDetail {
  return {
    id: `I_${number}`, number, title,
    bodyHtml: `<p>Body of ${title}</p><h2>PR tracker</h2>${trackerTable(`${prLink(12)} ✅`)}`,
    bodyMarkdown: '', state: 'open', authorLogin: 'connor', authorAvatarUrl: null,
    assignees: [{ login: 'someone', avatarUrl: null, url: null }],
    labels: [{ name: 'tracker', color: 'ffffff' }],
    createdAt: '2026-11-01T12:00:00Z', updatedAt: '2026-11-02T12:00:00Z',
    url: `https://github.com/acme/widgets/issues/${number}`, parent: null,
    comments: [{
      id: 'C1', createdAt: '2026-11-03T12:00:00Z', url: null,
      authorLogin: 'bob', authorAvatarUrl: null, authorUrl: null,
      bodyHtml: `<h2>Comment tracker</h2>${trackerTable('')}`,
    }],
    ...over,
  };
}

const tree = {
  owner: 'acme', repo: 'widgets', number: 1, title: 'Root tracker', state: 'open', url: '',
  completed: 1, total: 2,
  children: [{
    owner: 'acme', repo: 'widgets', number: 2, title: 'Child issue', state: 'closed', url: '',
    completed: 1, total: 1, children: [],
  }],
};

beforeEach(() => {
  localStorage.clear();
  server.use(
    http.get('/api/trackers/:owner/:repo/:number/tree', () => HttpResponse.json(tree)),
    http.get('/api/issues/:owner/:repo/:number', ({ params }) => {
      const n = Number(params.number);
      return HttpResponse.json(detail(n, n === 1 ? 'Root tracker' : 'Child issue'));
    }),
    http.post('/api/trackers/pr-status', () => HttpResponse.json({
      statuses: { 'acme/widgets#12': { state: 'merged', ci: 'success', title: 'Model PR', url: '' } },
    })),
  );
});

function Harness(props: { onClose?: () => void; onOpenPr?: (r: PrRef) => void; initialSelected?: PrRef }) {
  const chat = usePRChat({
    repoPathFor: () => undefined,
    isViewing: () => true,
    kind: 'issues',
    storageKey: ISSUE_CHAT_STORAGE_KEY,
  });
  return (
    <IssueWorkspace
      root={{ owner: 'acme', repo: 'widgets', number: 1 }}
      initialSelected={props.initialSelected}
      onClose={props.onClose ?? vi.fn()}
      onOpenPr={props.onOpenPr ?? vi.fn()}
      chat={chat}
    />
  );
}

describe('IssueWorkspace', () => {
  it('renders the tree, the GitHub-style body and the chat with a single close control', async () => {
    render(<Harness />);
    const workspace = screen.getByRole('dialog', { name: /issue workspace/i });
    expect(await within(workspace).findByText('Body of Root tracker')).toBeInTheDocument();
    expect(within(workspace).getByRole('heading', { name: /Root tracker/ })).toBeInTheDocument();
    expect(within(workspace).getByText('#1')).toBeInTheDocument();
    expect(within(workspace).getByText('Open')).toBeInTheDocument();
    expect(await within(workspace).findByText('Child issue', { selector: '.issue-tree-title' })).toBeInTheDocument();
    const chatRegion = within(workspace).getByRole('region', { name: 'Issue chat' });
    expect(within(chatRegion).getByPlaceholderText(/^Ask about this issue…/)).toBeInTheDocument();
    expect(screen.queryByText(/this PR/)).toBeNull();
    expect(screen.queryByRole('region', { name: 'PR chat' })).toBeNull();
    expect(within(workspace).getAllByRole('button', { name: /close/i })).toHaveLength(1);
    expect(screen.queryByText('Assignees')).toBeNull();
    expect(screen.queryByText('Labels')).toBeNull();
  });

  it('Refresh refetches the issue, the tree and PR statuses (skipping the server cache)', async () => {
    let issueCalls = 0;
    let treeCalls = 0;
    const statusBodies: Array<{ fresh?: boolean }> = [];
    server.use(
      http.get('/api/trackers/:owner/:repo/:number/tree', () => { treeCalls++; return HttpResponse.json(tree); }),
      http.get('/api/issues/:owner/:repo/:number', () => {
        issueCalls++;
        return HttpResponse.json(detail(1, issueCalls > 1 ? 'Root tracker v2' : 'Root tracker'));
      }),
      http.post('/api/trackers/pr-status', async ({ request }) => {
        statusBodies.push(await request.json() as { fresh?: boolean });
        return HttpResponse.json({ statuses: {} });
      }),
    );
    render(<Harness />);
    await screen.findByRole('heading', { name: /Root tracker/ });
    await waitFor(() => expect(statusBodies.length).toBeGreaterThan(0));
    expect(statusBodies.at(-1)?.fresh).toBeUndefined();

    await userEvent.click(screen.getByRole('button', { name: 'Refresh issue' }));
    expect(await screen.findByRole('heading', { name: /Root tracker v2/ })).toBeInTheDocument();
    await waitFor(() => expect(treeCalls).toBe(2));
    await waitFor(() => expect(statusBodies.at(-1)?.fresh).toBe(true));
  });

  it('opens a PR in the review drawer when a PR link is clicked', async () => {
    const onOpenPr = vi.fn();
    render(<Harness onOpenPr={onOpenPr} />);
    const body = await screen.findByText('Body of Root tracker');
    const link = within(body.closest('.markdown-body') as HTMLElement).getByRole('link', { name: '#12' });
    await waitFor(() => expect(link.nextElementSibling?.querySelector('.pr-live-merged')).not.toBeNull());
    await userEvent.click(link);
    expect(onOpenPr).toHaveBeenCalledWith({ owner: 'acme', repo: 'widgets', number: 12 });
  });

  it('shows the selected issue PR refs with live status in the tree', async () => {
    render(<Harness />);
    await screen.findByText('Body of Root tracker');
    const rootRow = (await screen.findByText('Root tracker', { selector: '.issue-tree-title' })).closest('.issue-tree-row') as HTMLElement;
    await waitFor(() => expect(rootRow.querySelector('.issue-tree-pr-merged')).not.toBeNull());
    expect(within(rootRow).getByText('#12')).toBeInTheDocument();
  });

  it('swaps the middle column when a tree node is selected', async () => {
    render(<Harness />);
    await screen.findByText('Body of Root tracker');
    await userEvent.click(await screen.findByText('Child issue', { selector: '.issue-tree-title' }));
    expect(await screen.findByText('Body of Child issue')).toBeInTheDocument();
  });

  it('starts on initialSelected', async () => {
    render(<Harness initialSelected={{ owner: 'acme', repo: 'widgets', number: 2 }} />);
    expect(await screen.findByText('Body of Child issue')).toBeInTheDocument();
  });

  it('closes on the close button and on Escape', async () => {
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);
    await userEvent.click(screen.getByRole('button', { name: /close/i }));
    expect(onClose).toHaveBeenCalledTimes(1);
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

const realLocalRepos = APP_CONFIG.localRepos;
afterEach(() => { APP_CONFIG.localRepos = realLocalRepos; });

const runningJob = (over: Partial<WorkJob> = {}): WorkJob => ({
  id: 'job-1', issue: { owner: 'acme', repo: 'widgets', number: 1 }, cell: { tableIndex: 0, rowIndex: 1, columnIndex: 2 },
  rowLabel: '2', repo: { owner: 'acme', repo: 'widgets' }, state: 'running', createdAt: 1, ...over,
});

/** Stream handler that replays `events` on every attach and then stays open. */
function replayStream(events: WorkJobEvent[]) {
  const enc = new TextEncoder();
  return http.get('/api/work-jobs/stream', () => new HttpResponse(new ReadableStream<Uint8Array>({
    start(c) { for (const e of events) c.enqueue(enc.encode(`event: job\ndata: ${JSON.stringify({ jobId: 'job-1', event: e })}\n\n`)); },
  }), { headers: { 'content-type': 'text/event-stream' } }));
}

/** `marker` is unique per body so a stale cached body (issue details are cached
 * across tests) is never the one queried. */
async function bodyCell(row: number, col: number, marker = 'Body of Root tracker'): Promise<HTMLElement> {
  const body = await screen.findByText(marker);
  const md = body.closest('.markdown-body') as HTMLElement;
  return md.querySelectorAll('tbody tr')[row].children[col] as HTMLElement;
}

describe('IssueWorkspace work jobs', () => {
  it('Start opens an inline confirm under the cell and posts the cell address and repoPath', async () => {
    APP_CONFIG.localRepos = { widgets: '/tmp/widgets' };
    let posted: unknown = null;
    server.use(http.post('/api/issues/:owner/:repo/:number/work', async ({ request }) => {
      posted = await request.json();
      return HttpResponse.json({ job: runningJob({ state: 'queued' }) });
    }), replayStream([{ type: 'state', state: 'queued' }]));
    render(<Harness />);
    const cell = await bodyCell(1, 2);
    await userEvent.click(within(cell).getByRole('button', { name: /start/i }));
    const confirm = within(cell).getByRole('group', { name: /start work job/i });
    expect(confirm).toHaveTextContent('2');
    expect(confirm).toHaveTextContent('PR');
    expect(within(confirm).getByRole('combobox', { name: /repo/i })).toHaveValue('acme/widgets');
    await userEvent.click(within(confirm).getByRole('button', { name: 'Start job' }));
    await waitFor(() => expect(posted).toEqual({
      cell: { tableIndex: 0, rowIndex: 1, columnIndex: 2 },
      rowLabel: '2', rowText: '2 | API | ',
      repo: { owner: 'acme', repo: 'widgets' }, repoPath: '/tmp/widgets',
    }));
    expect(await screen.findByRole('tab', { name: 'Jobs (1)', selected: true })).toBeInTheDocument();
    expect(within(cell).queryByRole('group', { name: /start work job/i })).toBeNull();
  });

  it('sends typed extra instructions with the job, and Cmd+Enter starts it', async () => {
    APP_CONFIG.localRepos = { widgets: '/tmp/widgets' };
    let posted: { notes?: string } | null = null;
    server.use(http.post('/api/issues/:owner/:repo/:number/work', async ({ request }) => {
      posted = (await request.json()) as { notes?: string };
      return HttpResponse.json({ job: runningJob({ state: 'queued' }) });
    }), replayStream([{ type: 'state', state: 'queued' }]));
    render(<Harness />);
    const cell = await bodyCell(1, 2);
    await userEvent.click(within(cell).getByRole('button', { name: /start/i }));
    const confirm = within(cell).getByRole('group', { name: /start work job/i });
    await userEvent.type(within(confirm).getByRole('textbox', { name: /extra instructions/i }), '  Only the mutation guard  {Meta>}{Enter}{/Meta}');
    await waitFor(() => expect(posted?.notes).toBe('Only the mutation guard'));
  });

  it('does not switch to Jobs when the issue changed while the start POST was in flight', async () => {
    APP_CONFIG.localRepos = { widgets: '/tmp/widgets' };
    let releasePost!: () => void;
    const postGate = new Promise<void>((r) => { releasePost = r; });
    let postedAt: string | null = null;
    server.use(http.post('/api/issues/:owner/:repo/:number/work', async ({ params }) => {
      postedAt = String(params.number);
      await postGate;
      return HttpResponse.json({ job: runningJob({ state: 'queued' }) });
    }));
    render(<Harness />);
    const cell = await bodyCell(1, 2);
    await userEvent.click(within(cell).getByRole('button', { name: /start/i }));
    await userEvent.click(within(cell).getByRole('button', { name: 'Start job' }));
    await waitFor(() => expect(postedAt).toBe('1'));
    await userEvent.click(await screen.findByText('Child issue', { selector: '.issue-tree-title' }));
    expect(await screen.findByText('Body of Child issue')).toBeInTheDocument();
    await act(async () => { releasePost(); await new Promise((r) => setTimeout(r, 30)); });
    expect(screen.getByRole('tab', { name: 'Chat' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Jobs (0)' })).toHaveAttribute('aria-selected', 'false');
  });

  it('defaults to the most common PR repo in the table when the issue repo has no checkout', async () => {
    APP_CONFIG.localRepos = { api: '/tmp/api' };
    server.use(http.get('/api/issues/:owner/:repo/:number', () => HttpResponse.json(detail(1, 'Root tracker', {
      bodyHtml: '<p>Body with API refs</p><h2>PR tracker</h2><table><thead><tr><th>#</th><th>PR</th></tr></thead><tbody>'
        + '<tr><td>1</td><td><a href="https://github.com/acme/api/pull/3">acme/api#3</a> ✅</td></tr>'
        + '<tr><td>2</td><td></td></tr></tbody></table>',
    }))));
    render(<Harness />);
    const cell = await bodyCell(1, 1, 'Body with API refs');
    await userEvent.click(within(cell).getByRole('button', { name: /start/i }));
    expect(within(cell).getByRole('combobox', { name: /repo/i })).toHaveValue('acme/api');
    expect(within(cell).getByRole('button', { name: 'Start job' })).toBeEnabled();
  });

  it('disables Start job when the repo has no local checkout', async () => {
    APP_CONFIG.localRepos = {};
    render(<Harness />);
    const cell = await bodyCell(1, 2);
    await userEvent.click(within(cell).getByRole('button', { name: /start/i }));
    const btn = within(cell).getByRole('button', { name: 'No local checkout for widgets in localRepos' });
    expect(btn).toBeDisabled();
  });

  it('shows a running job in Jobs with its log and working markers on its cell and tree node', async () => {
    server.use(
      http.get('/api/work-jobs', () => HttpResponse.json({ jobs: [runningJob()] })),
      replayStream([{ type: 'state', state: 'running' }, { type: 'delta', text: 'Editing the model' }]),
    );
    render(<Harness />);
    const cell = await bodyCell(1, 2);
    await waitFor(() => expect(within(cell).getByRole('status', { name: /working/i })).toBeInTheDocument());
    expect(within(cell).queryByRole('button', { name: /start/i })).toBeNull();
    const rootRow = (await screen.findByText('Root tracker', { selector: '.issue-tree-title' })).closest('.issue-tree-row') as HTMLElement;
    expect(within(rootRow).getByRole('status', { name: /working/i })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: 'Jobs (1)' }));
    const card = await screen.findByRole('article', { name: '2' });
    await waitFor(() => expect(card).toHaveTextContent('Editing the model'));
    expect(screen.queryByRole('region', { name: 'Issue chat' })).toBeNull();
    await userEvent.click(screen.getByRole('tab', { name: 'Chat' }));
    expect(screen.getByRole('region', { name: 'Issue chat' })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /close/i })).toHaveLength(1);
  });

  it('reattaches after unmount/remount and still shows the earlier log', async () => {
    server.use(
      http.get('/api/work-jobs', () => HttpResponse.json({ jobs: [runningJob()] })),
      replayStream([{ type: 'state', state: 'running' }, { type: 'delta', text: 'First step done' }]),
    );
    const first = render(<Harness />);
    await userEvent.click(await screen.findByRole('tab', { name: 'Jobs (1)' }));
    await waitFor(() => expect(screen.getByRole('article', { name: '2' })).toHaveTextContent('First step done'));
    first.unmount();
    render(<Harness />);
    await userEvent.click(await screen.findByRole('tab', { name: 'Jobs (1)' }));
    await waitFor(() => expect(screen.getByRole('article', { name: '2' })).toHaveTextContent('First step done'));
  });

  it('reloads the issue when a job finishes so its filled cell no longer offers Start', async () => {
    let issueGets = 0;
    const withRow2 = (filled: string) => detail(1, 'Root tracker', {
      bodyHtml: `<p>Body before reload</p><h2>PR tracker</h2>${trackerTable(`${prLink(12)} ✅`).replace('<td>API</td><td></td>', `<td>API</td><td>${filled}</td>`)}`,
    });
    const enc = new TextEncoder();
    let push!: (e: WorkJobEvent) => void;
    server.use(
      http.get('/api/issues/:owner/:repo/:number', () => {
        issueGets++;
        return HttpResponse.json(withRow2(issueGets === 1 ? '' : `${prLink(40)} 📝`));
      }),
      http.get('/api/work-jobs', () => HttpResponse.json({ jobs: [runningJob()] })),
      http.get('/api/work-jobs/stream', () => new HttpResponse(new ReadableStream<Uint8Array>({
        start(c) { push = (e) => c.enqueue(enc.encode(`event: job\ndata: ${JSON.stringify({ jobId: 'job-1', event: e })}\n\n`)); },
      }), { headers: { 'content-type': 'text/event-stream' } })),
    );
    render(<Harness />);
    const cell = await bodyCell(1, 2, 'Body before reload');
    await waitFor(() => expect(within(cell).getByRole('status', { name: /working/i })).toBeInTheDocument());
    expect(issueGets).toBe(1);
    act(() => {
      push({ type: 'pr', url: 'https://github.com/acme/widgets/pull/40', ref: { owner: 'acme', repo: 'widgets', number: 40 } });
      push({ type: 'state', state: 'done' });
    });
    await waitFor(() => expect(issueGets).toBe(2));
    const reloaded = await bodyCell(1, 2, 'Body before reload');
    await waitFor(() => expect(within(reloaded).getByRole('link', { name: '#40' })).toBeInTheDocument());
    expect(within(reloaded).queryByRole('button', { name: /start/i })).toBeNull();
  });

  it('shows a CELL_MISMATCH refusal in the confirm', async () => {
    APP_CONFIG.localRepos = { widgets: '/tmp/widgets' };
    server.use(http.post('/api/issues/:owner/:repo/:number/work', () => HttpResponse.json(
      { code: 'CELL_MISMATCH', message: 'That row is "3" in the issue\'s Markdown, not "2". Reload the issue and try again.' },
      { status: 409 },
    )));
    render(<Harness />);
    const cell = await bodyCell(1, 2);
    await userEvent.click(within(cell).getByRole('button', { name: /start/i }));
    await userEvent.click(within(cell).getByRole('button', { name: 'Start job' }));
    const confirm = within(cell).getByRole('group', { name: /start work job/i });
    await waitFor(() => expect(confirm).toHaveTextContent('That row is "3" in the issue\'s Markdown, not "2".'));
  });

  it('opens a done job PR in the review drawer', async () => {
    server.use(http.get('/api/work-jobs', () => HttpResponse.json({
      jobs: [runningJob({ state: 'done', prUrl: 'https://github.com/acme/widgets/pull/40' })],
    })));
    const onOpenPr = vi.fn();
    render(<Harness onOpenPr={onOpenPr} />);
    await userEvent.click(await screen.findByRole('tab', { name: 'Jobs (1)' }));
    await userEvent.click(await screen.findByRole('link', { name: 'acme/widgets#40' }));
    expect(onOpenPr).toHaveBeenCalledWith({ owner: 'acme', repo: 'widgets', number: 40 });
  });
});

describe('GitHubIssueView', () => {
  it('puts Start buttons on empty PR cells of body tracker tables only, not in comments', async () => {
    const onStartCell = vi.fn();
    const issue = detail(1, 'Root tracker');
    render(<GitHubIssueView issue={issue} onOpenPr={vi.fn()} onStartCell={onStartCell} />);
    const starts = screen.getAllByRole('button', { name: /start/i });
    // Body: row 2's PR cell is empty, row 1 already has #12. Comment table: none.
    expect(starts).toHaveLength(1);
    expect(starts[0].closest('.gh-timeline-comment')).toBeNull();
    await userEvent.click(starts[0]);
    expect(onStartCell).toHaveBeenCalledWith(
      { tableIndex: 0, rowIndex: 1, columnIndex: 2 }, '2', '2 | API | ', 'PR',
    );
  });

  it('puts Start buttons on the empty cells of a free-text step column', () => {
    const headers = ['Mutation', 'Subgraph', 'Owner', 'Employee id arg(s)',
      '1. Add member id', '2. Frontend', '3. Require member id', '4. Remove employee id'];
    const rows = [
      ['<code>updateEmployee</code>', 'billing', 'alice', '<code>employeeId</code>',
        'done (<code>companyMemberUuid</code> exists; old arg deprecated)',
        'callers already on member ids; mock fix 📝 <a href="https://github.com/acme/web/pull/53470">acme/web#53470</a>',
        'done (required now)', 'done (removed)'],
      ['<code>terminateEmployee</code>', 'hr', 'bob', '<code>id</code>', '', 'done (no callers)', 'done (required)', 'done (gone)'],
    ];
    const html = '<h2>PR tracker</h2><table><thead><tr>'
      + headers.map((h) => `<th>${h}</th>`).join('')
      + '</tr></thead><tbody>'
      + rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')
      + '</tbody></table>';
    const onStartCell = vi.fn();
    const { container } = render(
      <GitHubIssueView issue={detail(1, 'Root tracker', { bodyHtml: html, comments: [] })} onOpenPr={vi.fn()} onStartCell={onStartCell} />,
    );
    const starts = screen.getAllByRole('button', { name: /start/i });
    expect(starts).toHaveLength(1);
    const cell = container.querySelectorAll('tbody tr')[1].children[4];
    expect(cell).toContainElement(starts[0]);
  });

  it('shows a spinner instead of Start on a working cell', () => {
    render(
      <GitHubIssueView
        issue={detail(1, 'Root tracker')}
        onOpenPr={vi.fn()}
        onStartCell={vi.fn()}
        workingCells={new Set(['0:1:2'])}
      />,
    );
    expect(screen.queryByRole('button', { name: /start/i })).toBeNull();
    expect(screen.getByRole('status', { name: /working/i })).toBeInTheDocument();
  });

  it('renders the header, comments count and no sidebar', () => {
    render(<GitHubIssueView issue={detail(1, 'Root tracker')} onOpenPr={vi.fn()} />);
    const meta = screen.getByText(/opened this issue on/);
    expect(meta).toHaveTextContent(/^connor opened this issue on .+ · 1 comment$/);
    expect(screen.getByText('bob')).toBeInTheDocument();
    expect(screen.queryByText('Assignees')).toBeNull();
    expect(screen.queryByText('Development')).toBeNull();
  });

  it('posts a comment from the composer', async () => {
    let posted: unknown = null;
    server.use(http.post('/api/issues/:owner/:repo/:number/comments', async ({ request }) => {
      posted = await request.json();
      return HttpResponse.json({ url: 'https://github.com/acme/widgets/issues/1#c' });
    }));
    const onCommented = vi.fn();
    render(<GitHubIssueView issue={detail(1, 'Root tracker')} onOpenPr={vi.fn()} onCommented={onCommented} />);
    await userEvent.type(screen.getByRole('textbox', { name: /add a comment/i }), 'Looks good');
    await userEvent.click(screen.getByRole('button', { name: /^comment$/i }));
    await waitFor(() => expect(onCommented).toHaveBeenCalled());
    expect(posted).toEqual({ body: 'Looks good' });
    expect(screen.getByRole('textbox', { name: /add a comment/i })).toHaveValue('');
  });
});

describe('IssueWorkspace local drafts', () => {
  let stored: { body: string; baseBody: string; baseUpdatedAt: string | null; savedAt: string } | null;
  let puts: Array<{ body: string; baseSavedAt: string | null }>;
  let pushes: Array<{ force: boolean }>;
  let pushConflict: boolean;

  beforeEach(() => {
    stored = null;
    puts = [];
    pushes = [];
    pushConflict = false;
    server.use(
      http.get('/api/issues/:owner/:repo/:number', ({ params }) => {
        const n = Number(params.number);
        return HttpResponse.json(detail(n, n === 1 ? 'Root tracker' : 'Child issue', { bodyMarkdown: 'GitHub markdown body' }));
      }),
      http.get('/api/issues/:owner/:repo/:number/draft', () => HttpResponse.json({ draft: stored })),
      http.put('/api/issues/:owner/:repo/:number/draft', async ({ request }) => {
        const b = (await request.json()) as { body: string; baseSavedAt: string | null };
        puts.push(b);
        stored = { body: b.body, baseBody: 'GitHub markdown body', baseUpdatedAt: null, savedAt: `2026-11-06T10:00:0${puts.length}Z` };
        return HttpResponse.json({ draft: stored });
      }),
      http.delete('/api/issues/:owner/:repo/:number/draft', () => { stored = null; return HttpResponse.json({ ok: true }); }),
      http.post('/api/issues/:owner/:repo/:number/draft/push', async ({ request }) => {
        const b = (await request.json()) as { force: boolean };
        pushes.push(b);
        if (pushConflict && !b.force) return HttpResponse.json({ code: 'GITHUB_CHANGED', message: 'changed', githubBody: 'x' }, { status: 409 });
        stored = null;
        return HttpResponse.json({ ok: true });
      }),
    );
  });

  it('edits locally starting from the GitHub markdown, then shows the rendered draft with a banner', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(await screen.findByRole('button', { name: 'Edit locally' }));
    const editor = screen.getByRole('textbox', { name: 'Issue body (Markdown)' });
    expect(editor).toHaveValue('GitHub markdown body');
    await user.clear(editor);
    await user.type(editor, 'My local plan for #12');
    await user.click(screen.getByRole('button', { name: 'Save locally' }));

    expect(puts).toEqual([{ body: 'My local plan for #12', baseSavedAt: null }]);
    expect(await screen.findByText(/Local draft/)).toBeInTheDocument();
    expect(screen.getByText(/not on GitHub yet/)).toBeInTheDocument();
    expect(screen.queryByText('Body of Root tracker')).toBeNull();
    const link = screen.getByRole('link', { name: '#12' });
    expect(link).toHaveAttribute('href', 'https://github.com/acme/widgets/pull/12');
  });

  it('loads an existing draft on open and edits it with its savedAt as the base', async () => {
    stored = { body: 'Saved draft', baseBody: 'b', baseUpdatedAt: null, savedAt: '2026-11-05T09:00:00Z' };
    const user = userEvent.setup();
    render(<Harness />);
    expect(await screen.findByText('Saved draft')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    const editor = screen.getByRole('textbox', { name: 'Issue body (Markdown)' });
    expect(editor).toHaveValue('Saved draft');
    await user.type(editor, '!');
    await user.click(screen.getByRole('button', { name: 'Save locally' }));
    expect(puts[0]).toEqual({ body: 'Saved draft!', baseSavedAt: '2026-11-05T09:00:00Z' });
  });

  it('push clears the draft; a GitHub conflict offers Overwrite GitHub, which forces', async () => {
    stored = { body: 'Saved draft', baseBody: 'b', baseUpdatedAt: null, savedAt: '2026-11-05T09:00:00Z' };
    pushConflict = true;
    const user = userEvent.setup();
    render(<Harness />);
    await screen.findByText('Saved draft');
    await user.click(screen.getByRole('button', { name: 'Push to GitHub' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/changed on GitHub/);
    expect(screen.getByText('Saved draft')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Overwrite GitHub' }));
    await waitFor(() => expect(pushes).toEqual([{ force: false }, { force: true }]));
    expect(await screen.findByText('Body of Root tracker')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit locally' })).toBeInTheDocument();
  });

  it('discard asks first, then returns to the GitHub body', async () => {
    stored = { body: 'Saved draft', baseBody: 'b', baseUpdatedAt: null, savedAt: '2026-11-05T09:00:00Z' };
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const user = userEvent.setup();
    render(<Harness />);
    await screen.findByText('Saved draft');
    await user.click(screen.getByRole('button', { name: 'Discard' }));
    expect(confirm).toHaveBeenCalled();
    expect(await screen.findByText('Body of Root tracker')).toBeInTheDocument();
    confirm.mockRestore();
  });
});
