import { describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { server } from '../msw/server.js';
import { WorkersTab } from '../../src/components/WorkersTab.js';
import type { WorkerInfo, WorkersResponse } from '../../src/lib/api.js';

const worker = (over: Partial<WorkerInfo> = {}): WorkerInfo => ({
  id: 'hub-1', kind: 'Fix CI', label: 'acme/widgets#7', process: 'hub', status: 'running', pid: 42,
  cwd: '/tmp/wt', model: null, startedAt: Date.now() - 65_000, endedAt: null, timeoutMs: 1_800_000,
  toolCount: 3, lastTool: { name: 'Bash', summary: 'bin/rspec spec/a_spec.rb', at: Date.now() - 5_000 },
  costUsd: null, error: null, ...over,
});

const data = (over: Partial<WorkersResponse> = {}): WorkersResponse => ({
  running: [], preparing: [], recent: [], queues: [{ name: 'chat', running: 1, waiting: 2, concurrency: 3 }], runnerReachable: true, ...over,
});

describe('WorkersTab', () => {
  it('shows running workers with their latest tool and stops one', async () => {
    const onStop = vi.fn(async () => true);
    render(<WorkersTab data={data({ running: [worker()] })} error={null} onStop={onStop} />);
    const row = screen.getByRole('row', { name: 'Fix CI acme/widgets#7' });
    expect(within(row).getByRole('link', { name: 'acme/widgets#7' })).toHaveAttribute('href', 'https://github.com/acme/widgets/issues/7');
    expect(within(row).getByText('bin/rspec spec/a_spec.rb')).toBeInTheDocument();
    expect(within(row).getByText(/3 tool calls/)).toBeInTheDocument();
    expect(screen.getByText(/1\/3 running/)).toHaveTextContent('2 waiting');
    await userEvent.click(within(row).getByRole('button', { name: 'Stop' }));
    expect(onStop).toHaveBeenCalledWith('hub-1');
  });

  it('lists finished workers with their error and warns when the runner is down', () => {
    render(<WorkersTab
      data={data({ runnerReachable: false, recent: [worker({ status: 'timeout', endedAt: Date.now(), error: 'claude -p timed out after 300000ms' })] })}
      error={null}
      onStop={vi.fn()}
    />);
    expect(screen.getByText('No Claude processes running.')).toBeInTheDocument();
    expect(screen.getByText('timeout')).toBeInTheDocument();
    expect(screen.getByText('claude -p timed out after 300000ms')).toBeInTheDocument();
    expect(screen.getByText(/Work runner not reachable/)).toBeInTheDocument();
  });

  it('lists a queue slot that has not started claude yet as setting up, with Stop', async () => {
    const onStop = vi.fn(async () => true);
    render(<WorkersTab
      data={data({ preparing: [{ id: 'hub~chat~acme/widgets#9', process: 'hub', kind: 'PR chat', label: 'acme/widgets#9', phase: 'setting up', startedAt: Date.now() - 4000 }] })}
      error={null}
      onStop={onStop}
    />);
    expect(screen.getByRole('heading', { name: 'Running (1)' })).toBeInTheDocument();
    const row = screen.getByRole('row', { name: 'PR chat acme/widgets#9' });
    expect(within(row).getByText(/claude not started yet/)).toBeInTheDocument();
    await userEvent.click(within(row).getByRole('button', { name: 'Stop' }));
    expect(onStop).toHaveBeenCalledWith('hub~chat~acme/widgets#9');
  });

  it('opens a worker to show its prompt, text and tool calls, polling from the last seq', async () => {
    const afters: string[] = [];
    let calls = 0;
    server.use(http.get('/api/workers/hub-1', ({ request }) => {
      afters.push(new URL(request.url).searchParams.get('after') ?? '');
      calls++;
      const w = worker({ status: calls === 1 ? 'running' : 'done' });
      return HttpResponse.json(calls === 1
        ? { worker: w, prompt: 'Fix the build', output: null, firstSeq: 0, events: [
          { seq: 0, at: 1, type: 'text', text: 'Looking at CI.' },
          { seq: 1, at: 2, type: 'tool', name: 'Bash', summary: 'bin/rspec spec/b_spec.rb' },
          { seq: 2, at: 3, type: 'text', text: 'Found' },
        ] }
        : { worker: w, prompt: 'Fix the build', output: 'Done', firstSeq: 0, events: [{ seq: 2, at: 3, type: 'text', text: 'Found the typo.' }] });
    }));
    render(<WorkersTab data={data({ running: [worker()] })} error={null} onStop={vi.fn()} />);
    await userEvent.click(screen.getByRole('row', { name: 'Fix CI acme/widgets#7' }));
    const panel = await screen.findByLabelText('Worker activity');
    expect(within(panel).getByText('Fix the build')).toBeInTheDocument();
    expect(within(panel).getByText('Looking at CI.')).toBeInTheDocument();
    expect(within(panel).getByText('bin/rspec spec/b_spec.rb')).toBeInTheDocument();
    expect(await within(panel).findByText('Found the typo.', {}, { timeout: 3000 })).toBeInTheDocument();
    expect(afters).toEqual(['0', '2']);
    await userEvent.click(screen.getByRole('button', { name: /Hide activity/ }));
    expect(screen.queryByLabelText('Worker activity')).not.toBeInTheDocument();
  });

  it('shows a resumed chat\'s system prompt and earlier turns before this turn', async () => {
    server.use(http.get('/api/workers/hub-2', () => HttpResponse.json({
      worker: worker({ id: 'hub-2', kind: 'PR chat', status: 'done', endedAt: Date.now(), session: { id: 's', mode: 'resume' } }),
      prompt: '<reviewer_message>fix the title</reviewer_message>',
      systemPrompt: 'You are reviewing acme/widgets#7.',
      output: null, firstSeq: 0, events: [],
      earlierTurns: [{ at: 0, text: '<pr_description>Title: Example</pr_description>' }],
    })));
    render(<WorkersTab data={data({ recent: [worker({ id: 'hub-2', kind: 'PR chat', status: 'done', endedAt: Date.now() })] })} error={null} onStop={vi.fn()} />);
    await userEvent.click(screen.getByRole('row', { name: 'PR chat acme/widgets#7' }));
    const panel = await screen.findByLabelText('Worker activity');
    const summaries = within(panel).getAllByRole('group').map((g) => g.querySelector('summary')?.textContent);
    expect(summaries).toEqual(['System prompt', 'Earlier turn 1 (session start)', 'This turn']);
    expect(within(panel).getByText('<pr_description>Title: Example</pr_description>')).toBeInTheDocument();
  });

  it('shows a resumed turn\'s own cost, with the session total on hover', () => {
    render(<WorkersTab
      data={data({ recent: [
        { ...worker({ id: 'hub-3', kind: 'Issue chat', status: 'done', endedAt: Date.now(), toolCount: 0, costUsd: 18.29, session: { id: 's', mode: 'resume' } }), turnCostUsd: 0.11 },
        { ...worker({ id: 'hub-4', status: 'done', endedAt: Date.now(), toolCount: 2, costUsd: 0.4 }), turnCostUsd: 0.4 },
      ] })}
      error={null}
      onStop={vi.fn()}
    />);
    const turn = screen.getByText('$0.11');
    expect(turn).toHaveAttribute('title', 'This turn $0.11 · whole session $18.29');
    expect(screen.getByText('$0.40')).not.toHaveAttribute('title');
  });
});
