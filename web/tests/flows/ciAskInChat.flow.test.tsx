import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { App } from '../../src/App.js';
import type { ChatContext } from '../../src/lib/chatStream.js';
import { server } from '../msw/server.js';

const FAILURE_TEXT = `2 rspec failures on this PR\n${'spec/widget_spec.rb:12 expected 2, got 1\n'.repeat(200)}`;

// The real drawer needs Buildkite annotations to render its ask button; the
// App wiring is what's under test here.
vi.mock('../../src/components/CiChecksDrawer.js', () => ({
  CiChecksDrawer: ({ target, onAskAI }: { target: unknown; onAskAI?: (prompt: string) => void }) =>
    target && onAskAI
      ? <button type="button" onClick={() => onAskAI(FAILURE_TEXT)}>Ask AI about these 2 failures</button>
      : null,
}));

describe('CI checks → PR chat', () => {
  beforeEach(() => localStorage.clear());

  it('CI "Ask AI about these failures" opens PR drawer chat with ci context', async () => {
    const bodies: Array<{ message: string; context?: ChatContext[] }> = [];
    server.use(http.post('/api/pulls/:owner/:repo/:number/chat', async ({ request }) => {
      bodies.push(await request.json() as { message: string; context?: ChatContext[] });
      return new HttpResponse(
        'event: session\ndata: {"sessionId":"00000000-0000-4000-8000-000000000000","headSha":"sha-1"}\n\n' +
        'event: done\ndata: {"text":"ok","costUsd":null}\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      );
    }));
    expect(FAILURE_TEXT.length).toBeGreaterThan(4000);

    render(<App />);
    await userEvent.type(screen.getByPlaceholderText(/paste a github pr url/i), 'https://github.com/acme/widgets/pull/1');
    await userEvent.click(screen.getByRole('button', { name: /^add/i }));
    await userEvent.click(await screen.findByText(/Test PR/i));
    await screen.findByRole('textbox', { name: 'Message Claude' });

    const drawer = screen.getByRole('complementary', { name: /review drawer/i });
    await userEvent.click(drawer.querySelector('button.ci-badge')!);
    await userEvent.click(await screen.findByRole('button', { name: 'Ask AI about these 2 failures' }));

    expect(screen.queryByRole('button', { name: 'Ask AI about these 2 failures' })).not.toBeInTheDocument();
    const box = await screen.findByRole('textbox', { name: 'Message Claude' });
    await waitFor(() => expect(box).toHaveValue("What's causing these CI failures?"));
    expect(box).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Remove CI failures' })).toBeInTheDocument();
    expect(bodies).toHaveLength(0);

    await userEvent.type(box, '{Enter}');
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0].message).toBe("What's causing these CI failures?");
    expect(bodies[0].context).toEqual([{ kind: 'ci', excerpt: FAILURE_TEXT.slice(0, 4000) }]);

    // App dropped the handled request: closing and reopening the PR doesn't replay it.
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Message Claude' })).not.toBeInTheDocument());
    await userEvent.click(screen.getByText(/Test PR/i));
    const reopened = await screen.findByRole('textbox', { name: 'Message Claude' });
    expect(reopened).toHaveValue('');
    expect(screen.queryByRole('button', { name: 'Remove CI failures' })).not.toBeInTheDocument();
  });
});
