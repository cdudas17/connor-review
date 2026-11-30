import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  setChatSelectionHighlight, setChatSelectionHighlightStrong,
  CHAT_SELECTION_HIGHLIGHT as SOFT, CHAT_SELECTION_HIGHLIGHT_STRONG as STRONG,
} from '../../src/lib/chatSelectionHighlight.js';
import { installHighlightStub, removeHighlightStub, type FakeHighlight } from '../highlightStub.js';

function mkRange(text: string): Range {
  const p = document.createElement('p');
  p.textContent = text;
  document.body.appendChild(p);
  const r = document.createRange();
  r.selectNodeContents(p);
  return r;
}

describe('chatSelectionHighlight', () => {
  let highlights: Map<string, FakeHighlight>;
  beforeEach(() => { highlights = installHighlightStub(); });
  afterEach(() => { setChatSelectionHighlight(null); removeHighlightStub(); });

  it('paints the range under chat-selection and null clears it', () => {
    const r = mkRange('hello');
    setChatSelectionHighlight(r);
    expect(highlights.get(SOFT)?.ranges).toEqual([r]);
    setChatSelectionHighlight(null);
    expect(highlights.has(SOFT)).toBe(false);
    expect(highlights.has(STRONG)).toBe(false);
  });

  it('strong moves the range to chat-selection-strong and back', () => {
    const r = mkRange('hello');
    setChatSelectionHighlight(r);
    setChatSelectionHighlightStrong(true);
    expect(highlights.has(SOFT)).toBe(false);
    expect(highlights.get(STRONG)?.ranges).toEqual([r]);
    setChatSelectionHighlightStrong(false);
    expect(highlights.has(STRONG)).toBe(false);
    expect(highlights.get(SOFT)?.ranges).toEqual([r]);
  });

  it('strong is a no-op when nothing is painted, and a new paint resets to soft', () => {
    setChatSelectionHighlightStrong(true);
    expect(highlights.size).toBe(0);
    setChatSelectionHighlight(mkRange('a'));
    setChatSelectionHighlightStrong(true);
    const b = mkRange('b');
    setChatSelectionHighlight(b);
    expect(highlights.has(STRONG)).toBe(false);
    expect(highlights.get(SOFT)?.ranges).toEqual([b]);
  });

  it('stays hidden while a live selection overlaps it and paints once that selection leaves', () => {
    const r = mkRange('hello');
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(r.cloneRange());
    setChatSelectionHighlight(r);
    expect(highlights.size).toBe(0);

    sel.collapseToEnd();
    document.dispatchEvent(new Event('selectionchange'));
    expect(highlights.get(SOFT)?.ranges).toEqual([r]);

    const other = mkRange('elsewhere');
    sel.removeAllRanges();
    sel.addRange(other);
    document.dispatchEvent(new Event('selectionchange'));
    expect(highlights.get(SOFT)?.ranges).toEqual([r]);
    sel.removeAllRanges();
  });

  it('does not throw when CSS.highlights is undefined', () => {
    removeHighlightStub();
    expect(() => {
      setChatSelectionHighlight(mkRange('x'));
      setChatSelectionHighlightStrong(true);
      setChatSelectionHighlight(null);
    }).not.toThrow();
  });
});
