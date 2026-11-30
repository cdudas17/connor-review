import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, act, fireEvent } from '@testing-library/react';
import { useRef } from 'react';
import { useSelectionAttachment } from '../../src/hooks/useSelectionAttachment.js';
import type { ChatContext } from '../../src/lib/chatStream.js';

function Harness({ onChange, onFocusChat }: { onChange: (c: ChatContext[] | null, r?: Range) => void; onFocusChat: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useSelectionAttachment(ref, onChange, onFocusChat);
  return (
    <>
      <div ref={ref} data-testid="root">
        <p id="one">First paragraph</p>
        <p id="two">Second paragraph</p>
      </div>
      <p id="outside">Chat column text</p>
      <textarea aria-label="chat" />
    </>
  );
}

function select(el: Element) {
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  const r = document.createRange();
  r.selectNodeContents(el);
  sel.addRange(r);
  document.dispatchEvent(new Event('selectionchange'));
}

function collapse() {
  window.getSelection()!.removeAllRanges();
  document.dispatchEvent(new Event('selectionchange'));
}

describe('useSelectionAttachment', () => {
  let onChange: ReturnType<typeof vi.fn>;
  let onFocusChat: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    onChange = vi.fn();
    onFocusChat = vi.fn();
    render(<Harness onChange={onChange} onFocusChat={onFocusChat} />);
  });
  afterEach(() => {
    window.getSelection()?.removeAllRanges();
    vi.useRealTimers();
  });

  it('selectionchange inside root calls onChange with resolved ctx after a 150ms debounce', () => {
    select(document.getElementById('one')!);
    act(() => { vi.advanceTimersByTime(149); });
    expect(onChange).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(1); });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith([{ kind: 'text', text: 'First paragraph' }], expect.any(Range));
  });

  it('emits a snapshot clone of the range that later selection changes do not move', () => {
    select(document.getElementById('one')!);
    act(() => { vi.advanceTimersByTime(150); });
    const range = onChange.mock.calls[0][1] as Range;
    expect(range.toString()).toBe('First paragraph');
    const live = window.getSelection()!.getRangeAt(0);
    expect(range).not.toBe(live);
    live.selectNodeContents(document.getElementById('two')!);
    expect(range.toString()).toBe('First paragraph');
  });

  it('selection collapsing because focus moved outside root does NOT call onChange(null)', () => {
    select(document.getElementById('one')!);
    act(() => { vi.advanceTimersByTime(150); });
    onChange.mockClear();
    (document.querySelector('textarea') as HTMLTextAreaElement).focus();
    collapse();
    act(() => { vi.advanceTimersByTime(500); });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('clicking inside root to deselect clears the attachment', () => {
    select(document.getElementById('one')!);
    act(() => { vi.advanceTimersByTime(150); });
    onChange.mockClear();
    fireEvent.pointerDown(document.getElementById('two')!);
    collapse();
    act(() => { vi.advanceTimersByTime(150); });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(null);

    fireEvent.pointerDown(document.getElementById('two')!);
    collapse();
    act(() => { vi.advanceTimersByTime(150); });
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('clicking the chat pane keeps the attachment even after earlier clicks in root', () => {
    fireEvent.pointerDown(document.getElementById('one')!);
    select(document.getElementById('one')!);
    act(() => { vi.advanceTimersByTime(150); });
    onChange.mockClear();
    fireEvent.pointerDown(document.getElementById('outside')!);
    collapse();
    act(() => { vi.advanceTimersByTime(150); });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('a selection outside root is ignored', () => {
    select(document.getElementById('outside')!);
    act(() => { vi.advanceTimersByTime(500); });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('a new non-empty selection replaces the snapshot', () => {
    select(document.getElementById('one')!);
    act(() => { vi.advanceTimersByTime(150); });
    select(document.getElementById('two')!);
    act(() => { vi.advanceTimersByTime(150); });
    expect(onChange).toHaveBeenLastCalledWith([{ kind: 'text', text: 'Second paragraph' }], expect.any(Range));
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('rapid selection changes inside the debounce window emit once', () => {
    select(document.getElementById('one')!);
    act(() => { vi.advanceTimersByTime(100); });
    select(document.getElementById('two')!);
    act(() => { vi.advanceTimersByTime(150); });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith([{ kind: 'text', text: 'Second paragraph' }], expect.any(Range));
  });

  it.each([
    ['Cmd+L', { metaKey: true }],
    ['Ctrl+L', { ctrlKey: true }],
  ])('%s with a live selection calls onFocusChat', (_name, mods) => {
    select(document.getElementById('one')!);
    const ev = new KeyboardEvent('keydown', { key: 'l', bubbles: true, cancelable: true, ...mods });
    act(() => { window.dispatchEvent(ev); });
    expect(ev.defaultPrevented).toBe(true);
    expect(onFocusChat).toHaveBeenCalledTimes(1);
    // Flushes the pending snapshot so it is attached before the chat focuses.
    expect(onChange).toHaveBeenCalledWith([{ kind: 'text', text: 'First paragraph' }], expect.any(Range));
  });

  it('Cmd+L without selection does nothing', () => {
    const ev = new KeyboardEvent('keydown', { key: 'l', metaKey: true, bubbles: true, cancelable: true });
    act(() => { window.dispatchEvent(ev); });
    expect(ev.defaultPrevented).toBe(false);
    expect(onFocusChat).not.toHaveBeenCalled();
  });

  it('Cmd+L with a selection outside root does nothing', () => {
    select(document.getElementById('outside')!);
    const ev = new KeyboardEvent('keydown', { key: 'l', metaKey: true, bubbles: true, cancelable: true });
    act(() => { window.dispatchEvent(ev); });
    expect(ev.defaultPrevented).toBe(false);
    expect(onFocusChat).not.toHaveBeenCalled();
  });

  it('plain L does nothing', () => {
    select(document.getElementById('one')!);
    fireEvent.keyDown(window, { key: 'l' });
    expect(onFocusChat).not.toHaveBeenCalled();
  });
});
