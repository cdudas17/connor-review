import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type RefObject } from 'react';

/** Chat column width in px, shared by the review drawer and the issue workspace.
 * Clamped to [CHAT_MIN_W, half the container]. */
const CHAT_WIDTH_STORAGE_KEY = 'connor-review.chatWidth.v1';
const CHAT_DEFAULT_W = 440;
export const CHAT_MIN_W = 320;

function loadChatWidth(): number {
  try {
    const n = Number(localStorage.getItem(CHAT_WIDTH_STORAGE_KEY));
    return Number.isFinite(n) && n >= CHAT_MIN_W ? n : CHAT_DEFAULT_W;
  } catch { return CHAT_DEFAULT_W; }
}

/** Drag-to-resize for a chat column pinned to the right edge of `containerRef`.
 * The width persists on mouseup. `stopChatResize` ends an in-progress drag
 * (call it when the column goes away); unmount does the same. */
export function useChatWidth(containerRef: RefObject<HTMLElement>) {
  const [chatWidth, setChatWidth] = useState(loadChatWidth);
  const endChatResizeRef = useRef<(() => void) | null>(null);
  const startChatResize = useCallback((e: ReactMouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    endChatResizeRef.current?.();
    let latest: number | null = null;
    const onMove = (ev: MouseEvent) => {
      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const max = Math.max(CHAT_MIN_W, rect.width / 2);
      latest = Math.round(Math.min(max, Math.max(CHAT_MIN_W, rect.right - ev.clientX)));
      setChatWidth(latest);
    };
    const teardown = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      document.body.classList.remove('drawer-chat-resizing');
      if (endChatResizeRef.current === teardown) endChatResizeRef.current = null;
    };
    const onUp = () => {
      teardown();
      if (latest != null) {
        try { localStorage.setItem(CHAT_WIDTH_STORAGE_KEY, String(latest)); } catch { /* in-memory only */ }
      }
    };
    endChatResizeRef.current = teardown;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    document.body.classList.add('drawer-chat-resizing');
  }, [containerRef]);
  const stopChatResize = useCallback(() => endChatResizeRef.current?.(), []);
  useEffect(() => () => endChatResizeRef.current?.(), []);
  return { chatWidth, startChatResize, stopChatResize };
}
