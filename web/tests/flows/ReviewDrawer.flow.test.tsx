import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, within, act, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { App } from '../../src/App.js';
import { ReviewDrawer } from '../../src/components/ReviewDrawer.js';
import { prefetchPR } from '../../src/hooks/usePRDetails.js';
import type { PRChat } from '../../src/hooks/usePRChat.js';
import type { ChatContext } from '../../src/lib/chatStream.js';
import { server } from '../msw/server.js';
import { installHighlightStub, removeHighlightStub, type FakeHighlight } from '../highlightStub.js';
import { META_FIXTURE } from '../msw/handlers.js';
import type { ReviewThread } from '../../src/types.js';

const CHAT_WIDTH_KEY = 'connor-review.chatWidth.v1';
const PR1 = { owner: 'acme', repo: 'widgets', number: 1 };
const PR2 = { owner: 'acme', repo: 'widgets', number: 2 };

type DrawerProps = React.ComponentProps<typeof ReviewDrawer>;

function drawerProps(over: Partial<DrawerProps> = {}): DrawerProps {
  return {
    current: PR1,
    prs: [],
    pendingReviewId: null,
    viewedPaths: new Set(),
    onViewedChange: vi.fn(),
    onPendingReviewChange: vi.fn(),
    onAdvance: vi.fn(),
    onNavigatePrev: vi.fn(),
    onNavigateNext: vi.fn(),
    canNavigatePrev: false,
    canNavigateNext: false,
    onToast: vi.fn(),
    onSetStatus: vi.fn(),
    onClose: vi.fn(),
    conflictResolution: null,
    onResolveConflicts: vi.fn(),
    onDismissConflictResolution: vi.fn(),
    ciFix: null,
    onFixCi: vi.fn(),
    onDismissCiFix: vi.fn(),
    chat: null,
    onChatAsk: vi.fn(),
    onChatStop: vi.fn(),
    onChatRetry: vi.fn(),
    onChatClear: vi.fn(),
    onChatMarkRead: vi.fn(),
    ...over,
  };
}

function reviewDrawer(): HTMLElement {
  return screen.getByRole('complementary', { name: /review drawer/i });
}

/** Pins the drawer's measured box so drag maths is deterministic in jsdom. */
function stubDrawerRect(el: HTMLElement, left: number, width: number) {
  el.getBoundingClientRect = () => ({
    left, right: left + width, width, top: 0, bottom: 800, height: 800, x: left, y: 0, toJSON: () => ({}),
  });
}

function drag(handle: HTMLElement, fromX: number, toX: number) {
  fireEvent.mouseDown(handle, { clientX: fromX, button: 0 });
  fireEvent.mouseMove(window, { clientX: toX });
  fireEvent.mouseUp(window, { clientX: toX });
}

async function openFirstPRInApp() {
  const input = screen.getByPlaceholderText(/paste a github pr url/i);
  await userEvent.type(input, 'https://github.com/acme/widgets/pull/1');
  await userEvent.click(screen.getByRole('button', { name: /^add/i }));
  await userEvent.click(await screen.findByText(/Test PR/i));
  await screen.findByRole('button', { name: /^approve$/i });
}

describe('ReviewDrawer flow', () => {
  beforeEach(() => localStorage.clear());

  it('adds two PRs, approves the first, marks the second Reviewed, ends the queue', async () => {
    render(<App />);

    const input = screen.getByPlaceholderText(/paste a github pr url/i);

    await userEvent.type(input, 'https://github.com/acme/monorepo/pull/1');
    await userEvent.click(screen.getByRole('button', { name: /^add/i }));
    await screen.findByText(/Test PR/i);

    await userEvent.type(input, 'https://github.com/acme/monorepo/pull/2');
    await userEvent.click(screen.getByRole('button', { name: /^add/i }));
    await screen.findByText(/Second PR/i);

    // open the first one
    await userEvent.click(screen.getByText(/Test PR/i));
    await screen.findByRole('button', { name: /^approve$/i });

    // approve PR 1 — fires a fresh APPROVE review (no pending), advances to PR 2
    await userEvent.click(screen.getByRole('button', { name: /^approve$/i }));
    await screen.findByRole('heading', { name: /Second PR/i });

    // Reviewed on PR 2 — status flips to reviewed, drawer closes (no more untouched in queue).
    await userEvent.click(screen.getByRole('button', { name: /^reviewed$/i }));
    // Drawer closed → no review summary textarea on screen.
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByLabelText(/review summary/i)).not.toBeInTheDocument();
  });
});

describe('ReviewDrawer chat column', () => {
  beforeEach(() => localStorage.clear());

  it('chat column always renders beside the diff, with a single close button that closes the drawer', async () => {
    render(<App />);
    await openFirstPRInApp();

    const drawer = reviewDrawer();
    expect(drawer).toHaveClass('drawer-chat-open');
    const main = drawer.querySelector('.drawer-main') as HTMLElement;
    const chatCol = drawer.querySelector('.drawer-chat') as HTMLElement;
    expect(within(main).getByText('file.txt')).toBeInTheDocument();
    expect(within(chatCol).getByRole('region', { name: 'PR chat' })).toBeInTheDocument();
    expect(within(chatCol).getByRole('separator', { name: /resize chat/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Chat' })).not.toBeInTheDocument();

    const closes = screen.getAllByRole('button', { name: 'Close drawer' });
    expect(closes).toHaveLength(1);
    expect(chatCol).toContainElement(closes[0]);
    await userEvent.click(closes[0]);
    await waitFor(() => expect(screen.queryByRole('complementary', { name: /review drawer/i })).not.toBeInTheDocument());
  });

  it('width persists across remount', async () => {
    const first = render(<App />);
    await openFirstPRInApp();
    let drawer = reviewDrawer();
    stubDrawerRect(drawer, 48, 1200);
    drag(screen.getByRole('separator', { name: /resize chat/i }), 808, 748);
    expect(localStorage.getItem(CHAT_WIDTH_KEY)).toBe('500');
    first.unmount();

    render(<App />);
    await userEvent.click(await screen.findByText(/Test PR/i));
    await screen.findByRole('button', { name: /^approve$/i });
    drawer = reviewDrawer();
    expect(drawer.style.getPropertyValue('--chat-w')).toContain('500px');
    expect(drawer).toHaveClass('drawer-chat-open');
  });

  it('dragging the handle clamps width between 320px and 50% of drawer', async () => {
    render(<ReviewDrawer {...drawerProps()} />);
    const handle = await screen.findByRole('separator', { name: /resize chat/i });
    const drawer = reviewDrawer();
    stubDrawerRect(drawer, 48, 1200);
    const width = () => drawer.style.getPropertyValue('--chat-w');
    expect(width()).toContain('440px');

    drag(handle, 808, 1100); // 148px wide → clamped up
    expect(width()).toContain('320px');
    expect(handle).toHaveAttribute('aria-valuenow', '320');

    drag(handle, 928, 100); // 1148px wide → clamped to half the drawer
    expect(width()).toContain('600px');

    drag(handle, 648, 798);
    expect(width()).toContain('450px');
    expect(localStorage.getItem(CHAT_WIDTH_KEY)).toBe('450');
  });

  it('a drag interrupted by unmount leaves no window listeners or body class', async () => {
    const { unmount } = render(<ReviewDrawer {...drawerProps()} />);
    const handle = await screen.findByRole('separator', { name: /resize chat/i });
    stubDrawerRect(reviewDrawer(), 48, 1200);
    fireEvent.mouseDown(handle, { clientX: 808, button: 0 });
    expect(document.body).toHaveClass('drawer-chat-resizing');
    unmount();
    expect(document.body).not.toHaveClass('drawer-chat-resizing');
    fireEvent.mouseMove(window, { clientX: 748 });
    fireEvent.mouseUp(window, { clientX: 748 });
    expect(localStorage.getItem(CHAT_WIDTH_KEY)).toBeNull();
  });

  it('opening a PR with chat visible calls onChatMarkRead', async () => {
    const onChatMarkRead = vi.fn();
    const p = drawerProps({ onChatMarkRead });
    const { rerender } = render(<ReviewDrawer {...p} />);
    await screen.findByRole('region', { name: 'PR chat' });
    expect(onChatMarkRead).toHaveBeenCalledTimes(1);

    // A reply settling while visible marks read once; unrelated re-renders don't.
    const streaming: PRChat = {
      savedAt: 1, lastReadAt: 0,
      turns: [
        { id: 'u1', role: 'user', body: 'q', ts: 1 },
        { id: 'a1', role: 'ai', body: 'par', ts: 2, status: 'streaming' },
      ],
    };
    rerender(<ReviewDrawer {...p} chat={streaming} />);
    expect(onChatMarkRead).toHaveBeenCalledTimes(1);
    const settled: PRChat = { ...streaming, turns: [streaming.turns[0], { id: 'a1', role: 'ai', body: 'partial', ts: 3 }] };
    rerender(<ReviewDrawer {...p} chat={settled} />);
    expect(onChatMarkRead).toHaveBeenCalledTimes(2);
    rerender(<ReviewDrawer {...p} chat={{ ...settled }} />);
    expect(onChatMarkRead).toHaveBeenCalledTimes(2);

    // Switching PR marks the new one read (markRead is idempotent, so the
    // exact count across the meta reload doesn't matter).
    rerender(<ReviewDrawer {...p} chat={settled} current={PR2} />);
    await screen.findByRole('heading', { name: /Second PR/i });
    expect(onChatMarkRead.mock.calls.length).toBeGreaterThan(2);
  });

  it('chat is not rendered for meta.source === local', async () => {
    server.use(http.get('/api/pulls/:owner/:repo/:number', () => HttpResponse.json({ ...META_FIXTURE, source: 'local' })));
    const onChatMarkRead = vi.fn();
    render(<ReviewDrawer {...drawerProps({ onChatMarkRead })} />);
    await screen.findByRole('heading', { name: /Test PR/i });
    const drawer = reviewDrawer();
    expect(drawer).not.toHaveClass('drawer-chat-open');
    expect(drawer.querySelector('.drawer-chat')).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Close drawer' })).toHaveLength(1);
    expect(onChatMarkRead).not.toHaveBeenCalled();
  });

  it('review footer width tracks the main column', async () => {
    const style = document.createElement('style');
    // Vitest stubs CSS imports, so read the real stylesheet off disk.
    style.textContent = readFileSync(resolve(__dirname, '../../src/styles/app.css'), 'utf8');
    document.head.appendChild(style);
    try {
      render(<ReviewDrawer {...drawerProps()} />);
      await screen.findByRole('region', { name: 'PR chat' });
      const footer = reviewDrawer().querySelector('.review-footer') as HTMLElement;
      expect(getComputedStyle(footer).right).toBe('var(--chat-w)');
    } finally {
      style.remove();
    }
  });

  it('chatRequest appends context, prefills + focuses the composer; send drains pending context', async () => {
    const ctxA: ChatContext = { kind: 'description', text: 'desc' };
    const ctxB: ChatContext = { kind: 'ci', excerpt: 'boom' };
    const onChatAsk = vi.fn();
    const p = drawerProps({ onChatAsk });
    const { rerender } = render(<ReviewDrawer {...p} />);
    await screen.findByRole('textbox', { name: 'Message Claude' });

    rerender(<ReviewDrawer {...p} chatRequest={{ context: ctxA, message: 'Why this?', nonce: 1 }} />);
    const box = await screen.findByRole('textbox', { name: 'Message Claude' });
    await waitFor(() => expect(box).toHaveValue('Why this?'));
    expect(box).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Remove PR description' })).toBeInTheDocument();

    // Same nonce is ignored; a new one appends without prefilling.
    rerender(<ReviewDrawer {...p} chatRequest={{ context: ctxA, message: 'Why this?', nonce: 1 }} />);
    rerender(<ReviewDrawer {...p} chatRequest={{ context: ctxB, nonce: 2 }} />);
    expect(screen.getAllByRole('button', { name: /^Remove / })).toHaveLength(2);
    expect(box).toHaveValue('Why this?');

    await userEvent.click(screen.getByRole('button', { name: 'Remove PR description' }));
    expect(screen.getAllByRole('button', { name: /^Remove / })).toHaveLength(1);

    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(onChatAsk).toHaveBeenCalledWith('Why this?', [ctxB]);
    expect(screen.queryByRole('button', { name: /^Remove / })).not.toBeInTheDocument();

    // Pending context resets when the PR changes.
    rerender(<ReviewDrawer {...p} chatRequest={{ context: ctxA, nonce: 3 }} />);
    expect(screen.getAllByRole('button', { name: /^Remove / })).toHaveLength(1);
    rerender(<ReviewDrawer {...p} current={PR2} chatRequest={{ context: ctxA, nonce: 3 }} />);
    await screen.findByRole('heading', { name: /Second PR/i });
    expect(screen.queryByRole('button', { name: /^Remove / })).not.toBeInTheDocument();
    await act(async () => {});
  });
});

describe('ReviewDrawer per-PR chat state', () => {
  beforeEach(() => localStorage.clear());

  // Prefetched, so the drawer switches instantly and the chat column never unmounts.
  it('the composer draft does not carry over to another PR', async () => {
    const p = drawerProps();
    const { rerender } = render(<ReviewDrawer {...p} />);
    await userEvent.type(await screen.findByRole('textbox', { name: 'Message Claude' }), 'half-typed for PR 1');
    await act(() => prefetchPR(PR2));
    rerender(<ReviewDrawer {...p} current={PR2} />);
    await screen.findByRole('heading', { name: /Second PR/i });
    expect(await screen.findByRole('textbox', { name: 'Message Claude' })).toHaveValue('');
  });

  it('a chatRequest queued before the chat mounts is dropped when the PR changes', async () => {
    const p = drawerProps();
    const { rerender } = render(<ReviewDrawer {...p} />);
    rerender(<ReviewDrawer {...p} chatRequest={{ context: null, message: 'About PR 1', nonce: 1 }} />);
    expect(screen.queryByRole('textbox', { name: 'Message Claude' })).not.toBeInTheDocument();
    await act(() => prefetchPR(PR2));
    rerender(<ReviewDrawer {...p} current={PR2} chatRequest={{ context: null, message: 'About PR 1', nonce: 1 }} />);
    await screen.findByRole('heading', { name: /Second PR/i });
    const box = await screen.findByRole('textbox', { name: 'Message Claude' });
    await act(async () => {});
    expect(box).toHaveValue('');
  });

  it('Ask in chat chips stop at 4 and ignore duplicates', async () => {
    const p = drawerProps();
    const { rerender } = render(<ReviewDrawer {...p} />);
    await screen.findByRole('textbox', { name: 'Message Claude' });
    const ci = (n: number): ChatContext => ({ kind: 'ci', excerpt: `failure ${n}` });
    rerender(<ReviewDrawer {...p} chatRequest={{ context: ci(1), nonce: 1 }} />);
    rerender(<ReviewDrawer {...p} chatRequest={{ context: { kind: 'ci', excerpt: 'failure 1' }, nonce: 2 }} />);
    expect(screen.getAllByRole('button', { name: 'Remove CI failures' })).toHaveLength(1);
    for (let n = 2; n <= 5; n++) rerender(<ReviewDrawer {...p} chatRequest={{ context: ci(n), nonce: n + 1 }} />);
    expect(screen.getAllByRole('button', { name: 'Remove CI failures' })).toHaveLength(4);
    // A removal frees exactly one slot: the 5th chip was dropped, not held back.
    await userEvent.click(screen.getAllByRole('button', { name: 'Remove CI failures' })[0]);
    expect(screen.getAllByRole('button', { name: 'Remove CI failures' })).toHaveLength(3);
    rerender(<ReviewDrawer {...p} chatRequest={{ context: ci(6), nonce: 10 }} />);
    await userEvent.type(screen.getByRole('textbox', { name: 'Message Claude' }), 'why{Enter}');
    expect(p.onChatAsk).toHaveBeenCalledWith('why', [ci(2), ci(3), ci(4), ci(6)]);
  });
});

const WIDGET_DIFF = [
  'diff --git a/src/widget.ts b/src/widget.ts',
  'index 1111111..2222222 100644',
  '--- a/src/widget.ts',
  '+++ b/src/widget.ts',
  '@@ -1,3 +1,3 @@',
  ' export function widget() {',
  '-  return 1;',
  '+  return 2;',
  ' }',
  '',
].join('\n');

describe('ReviewDrawer highlight-to-context', () => {
  beforeEach(() => localStorage.clear());

  it('highlight diff lines, click chat textarea, type "what is this", Enter → POST body context[0] is the lines ctx with the highlighted text', async () => {
    const bodies: Array<{ message: string; context?: ChatContext[] }> = [];
    server.use(
      http.get('/api/pulls/:owner/:repo/:number/diff', () => HttpResponse.text(WIDGET_DIFF)),
      http.post('/api/pulls/:owner/:repo/:number/chat', async ({ request }) => {
        bodies.push(await request.json() as { message: string; context?: ChatContext[] });
        return new HttpResponse(
          'event: session\ndata: {"sessionId":"00000000-0000-4000-8000-000000000000","headSha":"sha-1"}\n\n' +
          'event: done\ndata: {"text":"ok","costUsd":null}\n\n',
          { headers: { 'content-type': 'text/event-stream' } },
        );
      }),
    );
    render(<App />);
    await openFirstPRInApp();
    const box = await screen.findByRole('textbox', { name: 'Message Claude' });

    const file = await waitFor(() => {
      const el = document.querySelector('[data-diff-path="src/widget.ts"]');
      if (!el) throw new Error('diff not rendered');
      return el as HTMLElement;
    });
    const startCell = file.querySelector('td.diff-code[data-change-key="N1"]')!;
    const endCell = file.querySelector('td.diff-code[data-change-key="I2"]')!;
    const range = document.createRange();
    range.setStart(startCell, 0);
    range.setEnd(endCell, endCell.childNodes.length);
    const highlighted = range.toString();
    act(() => {
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    });
    const chip = await screen.findByRole('button', { name: 'Remove src/widget.ts L1–2' });
    expect(chip).toBeInTheDocument();

    // Focusing the composer collapses the page selection; the snapshot sticks.
    await userEvent.click(box);
    act(() => {
      window.getSelection()!.removeAllRanges();
      document.dispatchEvent(new Event('selectionchange'));
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(screen.getByRole('button', { name: 'Remove src/widget.ts L1–2' })).toBeInTheDocument();

    await userEvent.type(box, 'what is this{Enter}');
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0].message).toBe('what is this');
    expect(bodies[0].context?.[0]).toEqual({
      kind: 'lines', path: 'src/widget.ts', startLine: 1, endLine: 2, side: 'RIGHT', text: highlighted,
    });
    expect(screen.queryByRole('button', { name: /^Remove src\/widget\.ts/ })).not.toBeInTheDocument();
  });

  it('Cmd+L with a live selection focuses the chat with the selection attached', async () => {
    render(<ReviewDrawer {...drawerProps()} />);
    const heading = await screen.findByRole('heading', { name: /Test PR/i });
    act(() => {
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      const r = document.createRange();
      r.selectNodeContents(heading);
      sel.addRange(r);
    });
    const ev = new KeyboardEvent('keydown', { key: 'l', metaKey: true, bubbles: true, cancelable: true });
    act(() => { window.dispatchEvent(ev); });
    expect(ev.defaultPrevented).toBe(true);
    const box = await screen.findByRole('textbox', { name: 'Message Claude' });
    await waitFor(() => expect(box).toHaveFocus());
    expect(screen.getByRole('button', { name: 'Remove Selection' })).toBeInTheDocument();
    window.getSelection()!.removeAllRanges();
  });
});

describe('ReviewDrawer attached-selection highlight', () => {
  let highlights: Map<string, FakeHighlight>;
  beforeEach(() => { localStorage.clear(); highlights = installHighlightStub(); });
  afterEach(() => { removeHighlightStub(); window.getSelection()?.removeAllRanges(); });

  async function attachHeadingSelection(p = drawerProps()) {
    const utils = render(<ReviewDrawer {...p} />);
    const heading = await screen.findByRole('heading', { name: /Test PR/i });
    const box = await screen.findByRole('textbox', { name: 'Message Claude' });
    act(() => {
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      const r = document.createRange();
      r.selectNodeContents(heading);
      sel.addRange(r);
      document.dispatchEvent(new Event('selectionchange'));
    });
    const chip = await screen.findByRole('button', { name: 'Remove Selection' });
    // The live selection still covers the text, so the tint stays hidden until focus moves away.
    expect(highlights.size).toBe(0);
    collapseLiveSelection();
    return { ...utils, p, heading, box, chip };
  }
  const selectionTint = () => highlights.get('chat-selection')?.ranges[0];
  const collapseLiveSelection = () => act(() => {
    window.getSelection()!.removeAllRanges();
    document.dispatchEvent(new Event('selectionchange'));
  });

  it('keeps the selected text tinted after focus moves to the composer', async () => {
    const { heading, box } = await attachHeadingSelection();
    const text = heading.textContent;
    await userEvent.click(box);
    act(() => {
      window.getSelection()!.removeAllRanges();
      document.dispatchEvent(new Event('selectionchange'));
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(selectionTint()?.toString()).toBe(text);
  });

  it('sending clears the tint', async () => {
    const { box } = await attachHeadingSelection();
    await userEvent.type(box, 'why{Enter}');
    expect(screen.queryByRole('button', { name: 'Remove Selection' })).not.toBeInTheDocument();
    expect(highlights.size).toBe(0);
  });

  it('removing the chip with × clears the tint', async () => {
    const { chip } = await attachHeadingSelection();
    expect(selectionTint()).toBeDefined();
    await userEvent.click(chip);
    expect(highlights.size).toBe(0);
  });

  it('switching PR clears the tint', async () => {
    const { p, rerender } = await attachHeadingSelection();
    expect(selectionTint()).toBeDefined();
    await act(() => prefetchPR(PR2));
    rerender(<ReviewDrawer {...p} current={PR2} />);
    await screen.findByRole('heading', { name: /Second PR/i });
    expect(highlights.size).toBe(0);
  });

  it('hovering the selection chip strengthens the tint; leaving restores it', async () => {
    const { chip } = await attachHeadingSelection();
    const pill = chip.closest('.pr-chat-chip') as HTMLElement;
    fireEvent.mouseEnter(pill);
    expect(highlights.has('chat-selection')).toBe(false);
    expect(highlights.get('chat-selection-strong')?.ranges).toHaveLength(1);
    fireEvent.mouseLeave(pill);
    expect(highlights.has('chat-selection-strong')).toBe(false);
    expect(selectionTint()).toBeDefined();
  });

  it('never paints for a local-source PR', async () => {
    server.use(http.get('/api/pulls/:owner/:repo/:number', () => HttpResponse.json({ ...META_FIXTURE, source: 'local' })));
    render(<ReviewDrawer {...drawerProps()} />);
    const heading = await screen.findByRole('heading', { name: /Test PR/i });
    act(() => {
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      const r = document.createRange();
      r.selectNodeContents(heading);
      sel.addRange(r);
      document.dispatchEvent(new Event('selectionchange'));
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(highlights.size).toBe(0);
  });

  it('an Ask in chat chip does not paint, and hovering it does not either', async () => {
    const p = drawerProps();
    const { rerender } = render(<ReviewDrawer {...p} />);
    await screen.findByRole('textbox', { name: 'Message Claude' });
    rerender(<ReviewDrawer {...p} chatRequest={{ context: { kind: 'ci', excerpt: 'boom' }, nonce: 1 }} />);
    const pill = (await screen.findByRole('button', { name: 'Remove CI failures' })).closest('.pr-chat-chip') as HTMLElement;
    expect(highlights.size).toBe(0);
    fireEvent.mouseEnter(pill);
    expect(highlights.size).toBe(0);
  });
});

const THREAD: ReviewThread = {
  id: 'THREAD_1',
  isResolved: false,
  isOutdated: false,
  path: 'src/widget.ts',
  line: 2,
  originalLine: 2,
  startLine: null,
  startSide: null,
  diffSide: 'RIGHT',
  comments: [
    { id: 'C1', url: 'https://github.com/acme/widgets/pull/1#discussion_r1', authorLogin: 'alice', body: 'Why 2?', createdAt: '2026-01-01T00:00:00Z' },
    { id: 'C2', url: 'https://github.com/acme/widgets/pull/1#discussion_r2', authorLogin: 'bob', body: 'Spec says so.', createdAt: '2026-01-01T01:00:00Z' },
  ],
};

function useWidgetPR(threads: ReviewThread[] = []) {
  server.use(
    http.get('/api/pulls/:owner/:repo/:number/diff', () => HttpResponse.text(WIDGET_DIFF)),
    http.get('/api/pulls/:owner/:repo/:number', () => HttpResponse.json({ ...META_FIXTURE, reviewThreads: threads })),
  );
}

function diffRow(changeKey: string): HTMLElement {
  const cell = document.querySelector(`[data-diff-path="src/widget.ts"] td.diff-code[data-change-key="${changeKey}"]`);
  if (!cell) throw new Error(`row ${changeKey} not rendered`);
  return cell.closest('tr') as HTMLElement;
}

describe('ReviewDrawer Ask in chat entry points', () => {
  beforeEach(() => localStorage.clear());

  it('inline composer Ask in chat opens chat with lines chip and the draft sent as message', async () => {
    useWidgetPR();
    const onChatAsk = vi.fn();
    render(<ReviewDrawer {...drawerProps({ onChatAsk })} />);
    await waitFor(() => diffRow('I2'));

    fireEvent.mouseDown(diffRow('N1').querySelector('.diff-gutter')!, { button: 0 });
    fireEvent.mouseMove(diffRow('I2').querySelector('.diff-gutter')!, { button: 0 });
    fireEvent.mouseUp(window);
    const composer = await screen.findByRole('textbox', { name: 'Add a comment' });
    await userEvent.type(composer, 'Is this off by one?');
    await userEvent.click(screen.getByRole('button', { name: 'Ask in chat' }));

    expect(screen.queryByRole('textbox', { name: 'Add a comment' })).not.toBeInTheDocument();
    const box = await screen.findByRole('textbox', { name: 'Message Claude' });
    await waitFor(() => expect(box).toHaveValue('Is this off by one?'));
    expect(box).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Remove src/widget.ts L1–2' })).toBeInTheDocument();
    expect(onChatAsk).not.toHaveBeenCalled();

    await userEvent.type(box, '{Enter}');
    expect(onChatAsk).toHaveBeenCalledWith('Is this off by one?', [
      { kind: 'lines', path: 'src/widget.ts', startLine: 1, endLine: 2, side: 'RIGHT' },
    ]);
  });

  it('thread Ask in chat sends thread excerpt context', async () => {
    useWidgetPR([THREAD]);
    const onChatAsk = vi.fn();
    render(<ReviewDrawer {...drawerProps({ onChatAsk })} />);
    await userEvent.click(await screen.findByRole('button', { name: /Conversations/ }));
    const card = document.querySelector('.conversation-card') as HTMLElement;
    const box = await screen.findByRole('textbox', { name: 'Message Claude' });

    // No draft: chip only, composer stays empty.
    await userEvent.click(within(card).getByRole('button', { name: 'Ask in chat' }));
    expect(screen.getByRole('button', { name: 'Remove Thread · src/widget.ts:2' })).toBeInTheDocument();
    await waitFor(() => expect(box).toHaveFocus());
    expect(box).toHaveValue('');

    // With a draft reply: it prefills the composer.
    await userEvent.type(within(card).getByPlaceholderText('Reply…'), 'Should I push back?');
    await userEvent.click(within(card).getByRole('button', { name: 'Ask in chat' }));
    await waitFor(() => expect(box).toHaveValue('Should I push back?'));
    await userEvent.type(box, '{Enter}');
    const threadCtx: ChatContext = {
      kind: 'thread',
      path: 'src/widget.ts',
      line: 2,
      url: 'https://github.com/acme/widgets/pull/1#discussion_r1',
      excerpt: 'Why 2?\n---\nSpec says so.',
    };
    // The second click re-attached the same thread; it is deduped.
    expect(onChatAsk).toHaveBeenCalledWith('Should I push back?', [threadCtx]);
  });

  it('thread excerpt is truncated to 4000 chars', async () => {
    const long: ReviewThread = { ...THREAD, comments: [{ ...THREAD.comments[0], body: 'x'.repeat(5000) }] };
    useWidgetPR([long]);
    const onChatAsk = vi.fn();
    render(<ReviewDrawer {...drawerProps({ onChatAsk })} />);
    await userEvent.click(await screen.findByRole('button', { name: /Conversations/ }));
    const card = document.querySelector('.conversation-card') as HTMLElement;
    await userEvent.click(within(card).getByRole('button', { name: 'Ask in chat' }));
    const box = await screen.findByRole('textbox', { name: 'Message Claude' });
    await userEvent.type(box, 'why{Enter}');
    const [, ctx] = onChatAsk.mock.calls[0] as [string, ChatContext[]];
    expect(ctx[0].kind === 'thread' && ctx[0].excerpt).toBe('x'.repeat(4000));
  });

  it('inline diff thread card Ask in chat attaches the thread too', async () => {
    useWidgetPR([THREAD]);
    render(<ReviewDrawer {...drawerProps()} />);
    const card = await waitFor(() => {
      const el = document.querySelector('.thread-card');
      if (!el) throw new Error('thread card not rendered');
      return el as HTMLElement;
    });
    await userEvent.click(within(card).getByRole('button', { name: 'Ask in chat' }));
    expect(await screen.findByRole('button', { name: 'Remove Thread · src/widget.ts:2' })).toBeInTheDocument();
  });

  it('no Ask AI button remains in footer', async () => {
    render(<ReviewDrawer {...drawerProps()} />);
    const footer = await waitFor(() => {
      const el = document.querySelector('.review-footer');
      if (!el) throw new Error('footer not rendered');
      return el as HTMLElement;
    });
    await userEvent.type(within(footer).getByLabelText(/review summary/i), 'lgtm');
    expect(within(footer).queryByRole('button', { name: /ask ai|ask in chat/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^ask ai$/i })).not.toBeInTheDocument();
  });

  it('reports each chatRequest nonce as handled once applied', async () => {
    const onChatRequestHandled = vi.fn();
    const p = drawerProps({ onChatRequestHandled });
    const { rerender } = render(<ReviewDrawer {...p} />);
    await screen.findByRole('textbox', { name: 'Message Claude' });
    rerender(<ReviewDrawer {...p} chatRequest={{ context: { kind: 'ci', excerpt: 'boom' }, nonce: 7 }} />);
    expect(onChatRequestHandled).toHaveBeenCalledWith(7);
    rerender(<ReviewDrawer {...p} chatRequest={{ context: { kind: 'ci', excerpt: 'boom' }, nonce: 7 }} />);
    expect(onChatRequestHandled).toHaveBeenCalledTimes(1);
  });
});

describe('App chat wiring', () => {
  beforeEach(() => localStorage.clear());

  it('bulk delete clears chat for removed PRs', async () => {
    const ts = Date.now();
    const entry = (n: number) => ({
      turns: [
        { id: `u${n}`, role: 'user', body: 'q', ts },
        { id: `a${n}`, role: 'ai', body: 'a', ts: ts + 1 },
      ],
      savedAt: ts + 1,
      lastReadAt: ts + 1,
    });
    localStorage.setItem('connor-review.prChat.v1', JSON.stringify({
      'acme/widgets#1': entry(1),
      'acme/widgets#2': entry(2),
    }));
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<App />);
    const input = screen.getByPlaceholderText(/paste a github pr url/i);
    await userEvent.type(input, 'https://github.com/acme/widgets/pull/1');
    await userEvent.click(screen.getByRole('button', { name: /^add/i }));
    await screen.findByText(/Test PR/i);
    expect(screen.getByLabelText('Claude has a saved response')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('checkbox', { name: /Select Test PR/i }));
    await userEvent.click(screen.getByRole('button', { name: 'Delete PR' }));
    expect(confirm).toHaveBeenCalled();
    const store = JSON.parse(localStorage.getItem('connor-review.prChat.v1') ?? '{}');
    expect(store['acme/widgets#1']).toBeUndefined();
    expect(store['acme/widgets#2']).toBeDefined();
    confirm.mockRestore();
  });

  it('a turn interrupted mid-stream shows its partial body, the error and Retry after a reload', async () => {
    const enc = new TextEncoder();
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    server.use(http.post('/api/pulls/:owner/:repo/:number/chat', () => {
      const body = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
      return new HttpResponse(body, { headers: { 'content-type': 'text/event-stream' } });
    }));
    const first = render(<App />);
    await openFirstPRInApp();
    await userEvent.type(await screen.findByRole('textbox', { name: 'Message Claude' }), 'what is this{Enter}');
    await waitFor(() => expect(ctrl).toBeDefined());
    act(() => {
      ctrl.enqueue(enc.encode('event: session\ndata: {"sessionId":"00000000-0000-4000-8000-000000000000","headSha":"sha-1"}\n\n'));
      ctrl.enqueue(enc.encode('event: delta\ndata: {"text":"half an answer"}\n\n'));
    });
    expect(await screen.findByText('half an answer')).toBeInTheDocument();
    first.unmount();

    render(<App />);
    await userEvent.click(await screen.findByText(/Test PR/i));
    expect(await screen.findByText('Interrupted — retry')).toBeInTheDocument();
    expect(screen.getByText('half an answer')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('a reply that lands after the drawer closes toasts and shows the unread badge', async () => {
    const enc = new TextEncoder();
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    server.use(http.post('/api/pulls/:owner/:repo/:number/chat', () => {
      const body = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
      return new HttpResponse(body, { headers: { 'content-type': 'text/event-stream' } });
    }));
    render(<App />);
    await openFirstPRInApp();
    const box = await screen.findByRole('textbox', { name: 'Message Claude' });
    await userEvent.type(box, 'what is this{Enter}');
    await waitFor(() => expect(ctrl).toBeDefined());
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Message Claude' })).not.toBeInTheDocument());

    act(() => {
      ctrl.enqueue(enc.encode('event: session\ndata: {"sessionId":"00000000-0000-4000-8000-000000000000","headSha":"sha-1"}\n\n'));
      ctrl.enqueue(enc.encode('event: done\ndata: {"text":"ok","costUsd":null}\n\n'));
      ctrl.close();
    });
    expect(await screen.findByText('Claude answered on acme/widgets#1 — reopen to see it')).toBeInTheDocument();
    expect(await screen.findByLabelText('New AI reply')).toBeInTheDocument();
  });
});
