import { useEffect, useRef, type RefObject } from 'react';
import type { ChatContext } from '../lib/chatStream.js';
import { resolveSelection, type ChangeLookup } from '../lib/selectionContext.js';

const DEBOUNCE_MS = 150;
const noLookup: ChangeLookup = () => null;

function liveRangeIn(root: HTMLElement | null): Range | null {
  const sel = window.getSelection();
  if (!root || !sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  return root.contains(range.commonAncestorContainer) ? range : null;
}

/** Mirrors the selection inside `rootRef` into `onChange` (debounced), with a
 * cloned `Range` so the caller can keep painting it. `rootRef` acts as its own
 * focus pane: deselecting while the user is interacting inside it (a click, arrow
 * keys) clears the attachment with `onChange(null)`, but a collapse caused by
 * moving to another pane (e.g. the chat composer) keeps it.
 * `Cmd/Ctrl+L` with a live selection attaches it and calls `onFocusChat`.
 * `lookup` maps diff change keys to line numbers; without it diff rows fall
 * back to a plain text attachment. */
export function useSelectionAttachment(
  rootRef: RefObject<HTMLElement>,
  onChange: (ctx: ChatContext[] | null, range?: Range) => void,
  onFocusChat: () => void,
  lookup: ChangeLookup = noLookup,
): void {
  const latest = useRef({ onChange, onFocusChat, lookup });
  latest.current = { onChange, onFocusChat, lookup };

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let attached = false;
    let inRootPane = false;
    const cancel = () => { if (timer != null) { clearTimeout(timer); timer = null; } };
    const emit = (range: Range, root: HTMLElement) => {
      const ctx = resolveSelection(range, root, latest.current.lookup);
      if (ctx.length === 0) return;
      attached = true;
      latest.current.onChange(ctx, range.cloneRange());
    };
    const trackPane = (e: Event) => {
      const root = rootRef.current;
      inRootPane = !!root && e.target instanceof Node && root.contains(e.target);
    };

    const onSelectionChange = () => {
      cancel();
      timer = setTimeout(() => {
        timer = null;
        const root = rootRef.current;
        const range = liveRangeIn(root);
        if (range && root) emit(range, root);
        else if (attached && inRootPane) {
          attached = false;
          latest.current.onChange(null);
        }
      }, DEBOUNCE_MS);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'l') return;
      const root = rootRef.current;
      const range = liveRangeIn(root);
      if (!range || !root) return;
      e.preventDefault();
      cancel();
      emit(range, root);
      latest.current.onFocusChat();
    };

    document.addEventListener('selectionchange', onSelectionChange);
    window.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', trackPane, true);
    document.addEventListener('focusin', trackPane, true);
    return () => {
      cancel();
      document.removeEventListener('selectionchange', onSelectionChange);
      window.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', trackPane, true);
      document.removeEventListener('focusin', trackPane, true);
    };
  }, [rootRef]);
}
