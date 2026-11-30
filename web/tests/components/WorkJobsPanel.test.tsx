import { describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { WorkJobsPanel } from '../../src/components/WorkJobsPanel.js';
import type { WorkJob, WorkJobEvent } from '../../src/lib/api.js';

const ISSUE = { owner: 'acme', repo: 'widgets', number: 1 };
const job = (over: Partial<WorkJob> = {}): WorkJob => ({
  id: 'job-1', issue: ISSUE, cell: { tableIndex: 0, rowIndex: 1, columnIndex: 2 }, rowLabel: 'API',
  repo: { owner: 'acme', repo: 'widgets' }, state: 'running', createdAt: 1, ...over,
});

function setup(jobs: WorkJob[], events: Record<string, WorkJobEvent[]> = {}, onAbort = vi.fn(async () => true), onDismiss = vi.fn(async (_ids: string[]) => {})) {
  const onOpenPr = vi.fn();
  render(<WorkJobsPanel jobs={jobs} eventsFor={(id) => events[id] ?? []} onAbort={onAbort} onOpenPr={onOpenPr} onDismiss={onDismiss} />);
  return { onAbort, onOpenPr, onDismiss };
}

describe('WorkJobsPanel', () => {
  it('shows an empty state without jobs', () => {
    setup([]);
    expect(screen.getByText(/No work jobs yet/)).toBeInTheDocument();
  });

  it('renders a running job with its log, collapsed tools and Stop', async () => {
    const { onAbort } = setup([job()], {
      'job-1': [
        { type: 'state', state: 'running' },
        { type: 'delta', text: 'Reading **the** issue. ' },
        { type: 'tool', name: 'Bash', summary: 'git status' },
        { type: 'tool', name: 'Edit', summary: 'src/a.ts' },
        { type: 'delta', text: 'Done editing.' },
      ],
    });
    const card = screen.getByRole('article', { name: 'API' });
    expect(within(card).getByText('running')).toHaveClass('work-job-state-running');
    expect(within(card).getByText('the').tagName).toBe('STRONG');
    expect(card.querySelector('.pr-chat-turn-body')).toHaveTextContent('Reading the issue. Done editing.');
    expect(within(card).getByText('Ran 2 tools')).toBeInTheDocument();
    await userEvent.click(within(card).getByRole('button', { name: 'Stop' }));
    expect(onAbort).toHaveBeenCalledWith('job-1');
  });

  it('shows the PR link for a done job and opens it in the drawer', async () => {
    const { onOpenPr } = setup([job({ state: 'done', prUrl: 'https://github.com/acme/widgets/pull/9' })]);
    const card = screen.getByRole('article', { name: 'API' });
    expect(within(card).queryByRole('button', { name: 'Stop' })).toBeNull();
    await userEvent.click(within(card).getByRole('link', { name: /acme\/widgets#9/ }));
    expect(onOpenPr).toHaveBeenCalledWith({ owner: 'acme', repo: 'widgets', number: 9 });
  });

  it('shows the error of a failed job', () => {
    setup([job({ state: 'failed', error: 'claude exited 1' })]);
    const card = screen.getByRole('article', { name: 'API' });
    expect(within(card).getByText('claude exited 1')).toBeInTheDocument();
    expect(within(card).queryByRole('button', { name: 'Stop' })).toBeNull();
  });

  it('shows an error on the card when Stop is rejected', async () => {
    setup([job()], {}, vi.fn(async () => { throw new Error('Not Found'); }));
    await userEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't stop the job: Not Found");
  });

  it('shows an error on the card when the server did not stop the job', async () => {
    setup([job()], {}, vi.fn(async () => false));
    await userEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't stop the job; it may still be running.");
  });

  it('clears one stale job from its card, or all failed/aborted jobs at once', async () => {
    const { onDismiss } = setup([
      job({ id: 'a', rowLabel: '1.1', state: 'failed', error: 'boom' }),
      job({ id: 'b', rowLabel: '2.1', state: 'aborted' }),
      job({ id: 'c', rowLabel: '3.1', state: 'running' }),
    ]);
    expect(within(screen.getByRole('article', { name: '3.1' })).queryByRole('button', { name: /Clear job/ })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Clear job 1.1' }));
    expect(onDismiss).toHaveBeenLastCalledWith(['a']);
    await userEvent.click(screen.getByRole('button', { name: 'Clear failed (2)' }));
    expect(onDismiss).toHaveBeenLastCalledWith(['a', 'b']);
  });

  it('shows the prompt sent to claude, collapsed', async () => {
    setup([job({ prompt: 'Implement row API of acme/widgets#1' })]);
    const text = screen.getByText('Implement row API of acme/widgets#1');
    expect(text).not.toBeVisible();
    await userEvent.click(screen.getByText('Prompt'));
    expect(text).toBeVisible();
  });

  it('offers Stop on a queued job', () => {
    setup([job({ state: 'queued' })]);
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument();
  });
});
