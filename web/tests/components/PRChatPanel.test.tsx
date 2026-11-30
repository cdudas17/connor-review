import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PRChatPanel, contextLabel } from '../../src/components/PRChatPanel.js';
import type { PRChat, ChatTurn } from '../../src/hooks/usePRChat.js';
import type { ChatContext } from '../../src/lib/chatStream.js';

function mkChat(turns: ChatTurn[]): PRChat {
  return { turns, savedAt: 1, lastReadAt: 1 };
}
const user = (id: string, body: string, extra: Partial<ChatTurn> = {}): ChatTurn => ({ id, role: 'user', body, ts: 1, ...extra });
const ai = (id: string, body: string, extra: Partial<ChatTurn> = {}): ChatTurn => ({ id, role: 'ai', body, ts: 2, ...extra });

function props(over: Partial<React.ComponentProps<typeof PRChatPanel>> = {}): React.ComponentProps<typeof PRChatPanel> {
  return {
    chat: null,
    onSend: vi.fn(), onStop: vi.fn(), onRetry: vi.fn(), onClear: vi.fn(), onClose: vi.fn(),
    pendingContext: [], onRemovePendingContext: vi.fn(),
    focusSignal: 0,
    ...over,
  };
}

describe('contextLabel', () => {
  it('formats each kind', () => {
    expect(contextLabel({ kind: 'lines', path: 'src/a.ts', startLine: 12, endLine: 18, side: 'RIGHT' })).toBe('src/a.ts L12–18');
    expect(contextLabel({ kind: 'lines', path: 'src/a.ts', endLine: 7, side: 'LEFT' })).toBe('src/a.ts L7 (old)');
    expect(contextLabel({ kind: 'lines', path: 'src/a.ts', startLine: 7, endLine: 7, side: 'RIGHT' })).toBe('src/a.ts L7');
    expect(contextLabel({ kind: 'thread', path: 'src/a.ts', line: 40, url: null, excerpt: 'x' })).toBe('Thread · src/a.ts:40');
    expect(contextLabel({ kind: 'thread', path: null, line: null, url: null, excerpt: 'x' })).toBe('Thread');
    expect(contextLabel({ kind: 'comment', url: null, author: 'alice', path: null, line: null, text: 'x' })).toBe("@alice's comment");
    expect(contextLabel({ kind: 'comment', url: null, author: null, path: null, line: null, text: 'x' })).toBe('Comment');
    expect(contextLabel({ kind: 'description', text: 'x' })).toBe('PR description');
    expect(contextLabel({ kind: 'text', text: 'x' })).toBe('Selection');
    expect(contextLabel({ kind: 'ci', excerpt: 'x' })).toBe('CI failures');
  });
});

describe('PRChatPanel', () => {
  it('shows empty-state copy when chat is null', () => {
    render(<PRChatPanel {...props()} />);
    expect(screen.getByText('Ask anything about this PR. Claude can read the diff, the repo, and run gh.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /chat/i })).toBeInTheDocument();
  });

  it('takes custom empty-state copy and can hide its close button', () => {
    render(<PRChatPanel {...props({ emptyState: 'Ask about this issue.', showClose: false })} />);
    expect(screen.getByText('Ask about this issue.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /close/i })).toBeNull();
  });

  it('defaults to the PR label and placeholder, and takes overrides', () => {
    const { unmount } = render(<PRChatPanel {...props()} />);
    expect(screen.getByRole('region', { name: 'PR chat' })).toBeInTheDocument();
    expect(screen.getByPlaceholderText(/^Ask about this PR…/)).toBeInTheDocument();
    unmount();
    render(<PRChatPanel {...props({ label: 'Issue chat', placeholder: 'Ask about this issue…' })} />);
    expect(screen.getByRole('region', { name: 'Issue chat' })).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Ask about this issue…')).toBeInTheDocument();
  });

  it('Enter sends, Shift+Enter inserts newline, empty draft does not send', async () => {
    const p = props();
    render(<PRChatPanel {...p} />);
    const ta = screen.getByRole('textbox') as HTMLTextAreaElement;
    await userEvent.type(ta, '{Enter}');
    expect(p.onSend).not.toHaveBeenCalled();
    await userEvent.type(ta, 'line 1{Shift>}{Enter}{/Shift}line 2');
    expect(p.onSend).not.toHaveBeenCalled();
    expect(ta.value).toBe('line 1\nline 2');
    await userEvent.type(ta, '{Enter}');
    expect(p.onSend).toHaveBeenCalledWith('line 1\nline 2');
    expect(ta.value).toBe('');
  });

  it('streaming turn renders partial markdown and a Stop button; Stop calls onStop', async () => {
    const p = props({ chat: mkChat([user('1', 'q'), ai('2', 'so **far**', { status: 'streaming' })]) });
    const { container } = render(<PRChatPanel {...p} />);
    expect(container.querySelector('.pr-chat-turn-ai .markdown-body strong')?.textContent).toBe('far');
    await userEvent.click(screen.getByRole('button', { name: /stop/i }));
    expect(p.onStop).toHaveBeenCalledTimes(1);
  });

  it('streaming turn with empty body shows Thinking…; queued shows waiting copy; send disabled and Enter ignored', async () => {
    const p = props({ chat: mkChat([user('1', 'q'), ai('2', '', { status: 'streaming' })]) });
    const { container, rerender } = render(<PRChatPanel {...p} />);
    expect(screen.getByText('Thinking…')).toBeInTheDocument();
    expect(container.querySelector('.loading-spinner')).not.toBeNull();
    expect((screen.getByRole('button', { name: /^send$/i }) as HTMLButtonElement).disabled).toBe(true);
    rerender(<PRChatPanel {...p} chat={mkChat([user('1', 'q'), ai('2', '', { status: 'queued' })])} />);
    expect(screen.getByText('Waiting for another reply to finish…')).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    expect(p.onSend).not.toHaveBeenCalled();
  });

  it('shows Still working… under partial text while the turn streams, and drops it once settled', () => {
    const p = props({ chat: mkChat([user('1', 'q'), ai('2', 'Resumed the agent, waiting on it.', { status: 'streaming' })]) });
    const { rerender } = render(<PRChatPanel {...p} />);
    expect(screen.getByText('Still working…')).toBeInTheDocument();
    rerender(<PRChatPanel {...p} chat={mkChat([user('1', 'q'), ai('2', 'Confirmed.')])} />);
    expect(screen.queryByText('Still working…')).toBeNull();
  });

  it('final body renders immediately once streaming stops; streaming updates are throttled', () => {
    vi.useFakeTimers();
    try {
      const p = props({ chat: mkChat([user('1', 'q'), ai('2', 'one', { status: 'streaming' })]) });
      const { container, rerender } = render(<PRChatPanel {...p} />);
      const text = () => container.querySelector('.pr-chat-turn-ai .markdown-body')?.textContent;
      expect(text()).toContain('one');
      rerender(<PRChatPanel {...p} chat={mkChat([user('1', 'q'), ai('2', 'one two', { status: 'streaming' })])} />);
      expect(text()).not.toContain('two');
      act(() => { vi.advanceTimersByTime(110); });
      expect(text()).toContain('two');
      rerender(<PRChatPanel {...p} chat={mkChat([user('1', 'q'), ai('2', 'one two three')])} />);
      expect(text()).toContain('three');
    } finally {
      vi.useRealTimers();
    }
  });

  it('tool activity renders as a collapsed "Ran 3 tools" line that expands to name + summary', async () => {
    const tools = [
      { name: 'Read', summary: 'src/a.ts' },
      { name: 'Grep', summary: 'foo' },
      { name: 'Bash', summary: 'gh pr view' },
    ];
    const { container } = render(<PRChatPanel {...props({ chat: mkChat([user('1', 'q'), ai('2', 'done', { tools })]) })} />);
    const details = container.querySelector('details') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    await userEvent.click(screen.getByText('Ran 3 tools'));
    expect(details.open).toBe(true);
    expect(screen.getByText('Grep')).toBeInTheDocument();
    expect(screen.getByText('gh pr view')).toBeInTheDocument();
  });

  it('error turn shows message and Retry', async () => {
    const p = props({ chat: mkChat([user('1', 'q'), ai('2', '', { status: 'error', error: 'claude CLI not found' })]) });
    render(<PRChatPanel {...p} />);
    expect(screen.getByText('claude CLI not found')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(p.onRetry).toHaveBeenCalledTimes(1);
  });

  it('a stored error turn (no status) still shows its message and Retry', async () => {
    const p = props({ chat: mkChat([user('1', 'q'), ai('2', 'partial answer', { error: 'Interrupted — retry' })]) });
    render(<PRChatPanel {...p} />);
    expect(screen.getByText('Interrupted — retry')).toBeInTheDocument();
    expect(screen.getByText('partial answer')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(p.onRetry).toHaveBeenCalledTimes(1);
  });

  it('an error turn with an empty message shows "Failed" and Retry', () => {
    render(<PRChatPanel {...props({ chat: mkChat([user('1', 'q'), ai('2', '', { status: 'error', error: '' })]) })} />);
    expect(screen.getByText('Failed')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument();
  });

  it('Retry only appears on the last turn', () => {
    const chat = mkChat([user('1', 'q'), ai('2', '', { error: 'Stopped' }), user('3', 'q2'), ai('4', 'ok')]);
    render(<PRChatPanel {...props({ chat })} />);
    expect(screen.getByText('Stopped')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();
  });

  it('Enter during IME composition does not send', () => {
    const p = props();
    render(<PRChatPanel {...p} />);
    const ta = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(ta, { target: { value: 'にほん' } });
    fireEvent.keyDown(ta, { key: 'Enter', isComposing: true });
    expect(p.onSend).not.toHaveBeenCalled();
    expect(ta.value).toBe('にほん');
    fireEvent.keyDown(ta, { key: 'Enter' });
    expect(p.onSend).toHaveBeenCalledWith('にほん');
  });

  it('user turn with context shows chip via contextLabel', () => {
    const context: ChatContext[] = [{ kind: 'description', text: 'hello' }];
    const { container } = render(<PRChatPanel {...props({ chat: mkChat([user('1', 'q', { context })]) })} />);
    expect(container.querySelector('.pr-chat-turn-user .pr-chat-chip')?.textContent).toContain('PR description');
  });

  it('pending chips show above composer with hover preview; × calls onRemovePendingContext(i)', async () => {
    const long = 'x'.repeat(300);
    const pendingContext: ChatContext[] = [
      { kind: 'text', text: long },
      { kind: 'ci', excerpt: 'boom' },
    ];
    const p = props({ pendingContext });
    render(<PRChatPanel {...p} />);
    const chip = screen.getByText('Selection').closest('.pr-chat-chip') as HTMLElement;
    expect(chip.title).toBe('x'.repeat(200));
    await userEvent.click(screen.getByRole('button', { name: 'Remove CI failures' }));
    expect(p.onRemovePendingContext).toHaveBeenCalledWith(1);
  });

  it('onHoverPendingContext gets the chip index on mouseenter/focus and null on mouseleave/blur', () => {
    const onHoverPendingContext = vi.fn();
    const pendingContext: ChatContext[] = [{ kind: 'text', text: 'a' }, { kind: 'ci', excerpt: 'boom' }];
    render(<PRChatPanel {...props({ pendingContext, onHoverPendingContext })} />);
    const chip = screen.getByText('CI failures').closest('.pr-chat-chip') as HTMLElement;
    fireEvent.mouseEnter(chip);
    expect(onHoverPendingContext).toHaveBeenLastCalledWith(1);
    fireEvent.mouseLeave(chip);
    expect(onHoverPendingContext).toHaveBeenLastCalledWith(null);
    fireEvent.focus(screen.getByRole('button', { name: 'Remove Selection' }));
    expect(onHoverPendingContext).toHaveBeenLastCalledWith(0);
    fireEvent.blur(screen.getByRole('button', { name: 'Remove Selection' }));
    expect(onHoverPendingContext).toHaveBeenLastCalledWith(null);
  });

  it('migrated turns show a single divider before the first migrated turn', () => {
    const chat = mkChat([
      user('1', 'old q', { migrated: true }), ai('2', 'old a', { migrated: true }),
      user('3', 'new q'), ai('4', 'new a'),
    ]);
    const { container } = render(<PRChatPanel {...props({ chat })} />);
    expect(screen.getAllByText('Earlier inline questions')).toHaveLength(1);
    const items = Array.from(container.querySelectorAll('.pr-chat-turns > li'));
    expect(items[0].querySelector('.pr-chat-divider')).not.toBeNull();
    expect(items[2].querySelector('.pr-chat-divider')).toBeNull();
  });

  it('Clear and close fire handlers', async () => {
    const p = props({ chat: mkChat([user('1', 'q'), ai('2', 'a')]) });
    render(<PRChatPanel {...p} />);
    expect(screen.getByText('2 turns')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /clear/i }));
    await userEvent.click(screen.getByRole('button', { name: /close/i }));
    expect(p.onClear).toHaveBeenCalledTimes(1);
    expect(p.onClose).toHaveBeenCalledTimes(1);
  });

  it('auto-scrolls to bottom on new delta unless the user has scrolled up more than 80px', () => {
    const base = props({ chat: mkChat([user('1', 'q'), ai('2', 'a', { status: 'streaming' })]) });
    const { container, rerender } = render(<PRChatPanel {...base} />);
    const list = container.querySelector('.pr-chat-list') as HTMLElement;
    Object.defineProperty(list, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(list, 'clientHeight', { value: 200, configurable: true });
    list.scrollTop = 0;
    let top = 0;
    Object.defineProperty(list, 'scrollTop', { get: () => top, set: (v) => { top = v; }, configurable: true });

    top = 800; // at bottom
    fireEvent.scroll(list);
    rerender(<PRChatPanel {...base} chat={mkChat([user('1', 'q'), ai('2', 'ab', { status: 'streaming' })])} />);
    expect(top).toBe(1000);

    top = 100; // scrolled up 700px
    fireEvent.scroll(list);
    rerender(<PRChatPanel {...base} chat={mkChat([user('1', 'q'), ai('2', 'abc', { status: 'streaming' })])} />);
    expect(top).toBe(100);

    top = 730; // 70px from bottom: still sticky
    fireEvent.scroll(list);
    rerender(<PRChatPanel {...base} chat={mkChat([user('1', 'q'), ai('2', 'abcd', { status: 'streaming' })])} />);
    expect(top).toBe(1000);
  });

  it('focusSignal change focuses the textarea', () => {
    const p = props();
    const { rerender } = render(<PRChatPanel {...p} />);
    expect(screen.getByRole('textbox')).not.toHaveFocus();
    rerender(<PRChatPanel {...p} focusSignal={1} />);
    expect(screen.getByRole('textbox')).toHaveFocus();
  });

  it('draftSignal replaces the draft only when its nonce changes', async () => {
    const p = props();
    const { rerender } = render(<PRChatPanel {...p} draftSignal={{ text: 'ignored on mount', nonce: 1 }} />);
    const box = screen.getByRole('textbox');
    expect(box).toHaveValue('');
    await userEvent.type(box, 'typed');
    rerender(<PRChatPanel {...p} draftSignal={{ text: 'prefilled', nonce: 2 }} />);
    expect(box).toHaveValue('prefilled');
    await userEvent.type(box, ' more');
    rerender(<PRChatPanel {...p} draftSignal={{ text: 'prefilled', nonce: 2 }} />);
    expect(box).toHaveValue('prefilled more');
  });
});
