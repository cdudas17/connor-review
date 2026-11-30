import { __resetChatSelectionHighlight } from '../src/lib/chatSelectionHighlight.js';

/** jsdom has no CSS Custom Highlight API; minimal Map-backed stand-in. */
export class FakeHighlight {
  ranges: Range[];
  constructor(...ranges: Range[]) { this.ranges = ranges; }
}

export function installHighlightStub(): Map<string, FakeHighlight> {
  const highlights = new Map<string, FakeHighlight>();
  (globalThis as unknown as { Highlight: unknown }).Highlight = FakeHighlight;
  (globalThis as unknown as { CSS: unknown }).CSS = { highlights };
  return highlights;
}

export function removeHighlightStub(): void {
  __resetChatSelectionHighlight();
  delete (globalThis as unknown as { Highlight?: unknown }).Highlight;
  delete (globalThis as unknown as { CSS?: unknown }).CSS;
}
