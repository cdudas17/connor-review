export const CHAT_SELECTION_HIGHLIGHT = 'chat-selection';
export const CHAT_SELECTION_HIGHLIGHT_STRONG = 'chat-selection-strong';

let painted: Range | null = null;
let strong = false;
let listening = false;

function registry(): Map<string, unknown> | null {
  if (typeof CSS === 'undefined' || !('highlights' in CSS)) return null;
  return (CSS as unknown as { highlights: Map<string, unknown> }).highlights;
}

function overlapsLiveSelection(range: Range): boolean {
  const sel = typeof window === 'undefined' ? null : window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return false;
  const live = sel.getRangeAt(0);
  try {
    // START_TO_END compares live's end with range's start; END_TO_START compares live's start with range's end.
    return live.compareBoundaryPoints(Range.START_TO_END, range) > 0
      && live.compareBoundaryPoints(Range.END_TO_START, range) < 0;
  } catch {
    return false;
  }
}

// The live selection already shows the text; painting under it too would stack two translucent tints.
function render(): void {
  const highlights = registry();
  if (!highlights) return;
  highlights.delete(CHAT_SELECTION_HIGHLIGHT);
  highlights.delete(CHAT_SELECTION_HIGHLIGHT_STRONG);
  if (!painted || overlapsLiveSelection(painted)) return;
  highlights.set(strong ? CHAT_SELECTION_HIGHLIGHT_STRONG : CHAT_SELECTION_HIGHLIGHT, new Highlight(painted));
}

function listen(on: boolean): void {
  if (typeof document === 'undefined' || on === listening) return;
  listening = on;
  if (on) document.addEventListener('selectionchange', render);
  else document.removeEventListener('selectionchange', render);
}

/** Paint (or clear, with null) the attached-selection tint, hidden while a live selection overlaps it. No-op when CSS.highlights is unsupported. */
export function setChatSelectionHighlight(range: Range | null): void {
  painted = range;
  strong = false;
  listen(range != null);
  render();
}

/** Switch between soft and strong tint for the currently painted range (chip hover). No-op if nothing painted / unsupported. */
export function setChatSelectionHighlightStrong(next: boolean): void {
  if (!painted) return;
  strong = next;
  render();
}

/** Test-only: forget the painted range. */
export function __resetChatSelectionHighlight(): void {
  painted = null;
  strong = false;
  listen(false);
}
