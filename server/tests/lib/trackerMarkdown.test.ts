import { describe, it, expect } from 'vitest';
import {
  findTrackerBlock,
  extractPrRefs,
  prRefKey,
  readCell,
  plainCellText,
  findRowByLabel,
  readColumnHeader,
  writeCell,
  recomputeStatusLine,
  syncPrMarkers,
  readStatusLine,
} from '../../src/lib/trackerMarkdown.js';

const def = { owner: 'o', repo: 'r' };
const NBSP = ' ';

describe('prRefKey', () => {
  it('formats owner/repo#N', () => {
    expect(prRefKey({ owner: 'o', repo: 'r', number: 3 })).toBe('o/r#3');
  });
});

describe('extractPrRefs', () => {
  it('parses a same-repo ref with an emoji', () => {
    expect(extractPrRefs('#12 ✅', def)).toEqual([{ owner: 'o', repo: 'r', number: 12 }]);
  });
  it('parses a cross-repo ref', () => {
    expect(extractPrRefs('acme/web#53470 📝', def)).toEqual([
      { owner: 'acme', repo: 'web', number: 53470 },
    ]);
  });
  it('parses a markdown link once', () => {
    expect(extractPrRefs('[#7](https://github.com/o/r/pull/7) 🟡', def)).toEqual([
      { owner: 'o', repo: 'r', number: 7 },
    ]);
  });
  it('parses a bare PR URL', () => {
    expect(extractPrRefs('https://github.com/a/b/pull/9', def)).toEqual([
      { owner: 'a', repo: 'b', number: 9 },
    ]);
  });
  it('dedupes and keeps document order', () => {
    expect(extractPrRefs('#2 ✅ then #1 and #2 again', def).map((r) => r.number)).toEqual([2, 1]);
  });
  it('parses refs with nbsp before the emoji', () => {
    expect(extractPrRefs(`#5${NBSP}🟡`, def)).toEqual([{ owner: 'o', repo: 'r', number: 5 }]);
  });
});

const body = [
  '# Title',
  '',
  '| A | B | C |',
  '|---|---|---|',
  '| a1 | b1 | c1 |',
  '| a2 | b2 |  |',
  '',
  'text',
  '',
  '| X | Y |',
  '| --- | --- |',
  '| x \\| pipe | |',
  '',
].join('\n');

describe('readCell', () => {
  it('reads trimmed cell content', () => {
    expect(readCell(body, { tableIndex: 0, rowIndex: 0, columnIndex: 1 })).toBe('b1');
  });
  it('reads escaped pipes as part of the cell', () => {
    expect(readCell(body, { tableIndex: 1, rowIndex: 0, columnIndex: 0 })).toBe('x \\| pipe');
  });
  it('returns null when out of range', () => {
    expect(readCell(body, { tableIndex: 0, rowIndex: 5, columnIndex: 0 })).toBeNull();
    expect(readCell(body, { tableIndex: 3, rowIndex: 0, columnIndex: 0 })).toBeNull();
    expect(readCell(body, { tableIndex: 0, rowIndex: 0, columnIndex: 9 })).toBeNull();
  });
});

describe('plainCellText / findRowByLabel', () => {
  it('strips backticks, bold and links', () => {
    expect(plainCellText(' **[`A1`](https://x.test/a)** ')).toBe('A1');
    expect(plainCellText('`code` and [text](u)')).toBe('code and text');
  });

  it('finds the first body row whose first cell matches the label', () => {
    const body = '| Row | PR |\n| --- | --- |\n| A0 | |\n| **A1** | |\n\n| Row |\n| --- |\n| A1 |';
    expect(findRowByLabel(body, 0, 'A1')).toBe(1);
    expect(findRowByLabel(body, 1, ' A1 ')).toBe(0);
    expect(findRowByLabel(body, 0, 'B9')).toBeNull();
    expect(findRowByLabel(body, 5, 'A1')).toBeNull();
  });
});

describe('writeCell', () => {
  it('writes into an empty cell and changes nothing else', () => {
    const out = writeCell(body, { tableIndex: 0, rowIndex: 1, columnIndex: 2 }, '#99 📝');
    expect(out).toBe(body.replace('| a2 | b2 |  |', '| a2 | b2 | #99 📝 |'));
  });
  it('works on the second table with escaped pipes in a sibling cell', () => {
    const out = writeCell(body, { tableIndex: 1, rowIndex: 0, columnIndex: 1 }, '#1 ✅');
    expect(out).toBe(body.replace('| x \\| pipe | |', '| x \\| pipe | #1 ✅ |'));
  });
  it('throws CELL_NOT_EMPTY on a filled cell', () => {
    expect(() => writeCell(body, { tableIndex: 0, rowIndex: 0, columnIndex: 0 }, 'x')).toThrow(
      'CELL_NOT_EMPTY',
    );
  });
  it('throws CELL_NOT_FOUND when out of range', () => {
    expect(() => writeCell(body, { tableIndex: 0, rowIndex: 9, columnIndex: 0 }, 'x')).toThrow(
      'CELL_NOT_FOUND',
    );
  });
  it('preserves CRLF line endings', () => {
    const crlf = '| A | B |\r\n|---|---|\r\n| x |  |\r\n';
    const out = writeCell(crlf, { tableIndex: 0, rowIndex: 0, columnIndex: 1 }, '#1 ✅');
    expect(out).toBe('| A | B |\r\n|---|---|\r\n| x | #1 ✅ |\r\n');
  });
});

describe('findTrackerBlock', () => {
  it('spans the tracker H2 up to the next H1/H2, ignoring H3s', () => {
    const lines = ['# Title', 'intro', '## PR Tracker', 'a', '### Sub', 'b', '## Notes', 'c'];
    expect(findTrackerBlock(lines)).toEqual({ h2: 2, end: 6 });
    expect(findTrackerBlock(['## Tracker', 'x'])).toEqual({ h2: 0, end: 2 });
    expect(findTrackerBlock(['## Plan', 'x'])).toBeNull();
  });
});

describe('recomputeStatusLine', () => {
  const tracker = (status: string) =>
    [
      '# Epic',
      '',
      'Intro #5 ✅ outside tracker',
      '',
      '## Progress Tracker',
      '',
      status,
      '',
      '| Task | PR |',
      '|---|---|',
      '| one | #1 ✅ |',
      '| two | #2 🟡 |',
      '| three | o2/r2#3 📝 |',
      '| four | [#4](https://github.com/o/r/pull/4) ✅ |',
      '| five | |',
      '',
      '## Other',
      '',
      '| a | b |',
      '|---|---|',
      '| z | #9 ✅ |',
      '',
    ].join('\n');

  it('replaces an existing status line', () => {
    const out = recomputeStatusLine(
      tracker('**Status: 0% complete — 0 of 0 PR cells merged.**'),
      new Set(['o/r#1']),
      def,
    );
    expect(out).toBe(tracker('**Status: 25% complete — 1 of 4 PR cells merged.**'));
  });
  it('inserts a status line under the H2 when missing', () => {
    const noStatus = tracker('').replace('\n\n\n\n| Task', '\n\n| Task');
    const out = recomputeStatusLine(noStatus, new Set(['o/r#1', 'o/r#2']), def);
    expect(out).toContain(
      '## Progress Tracker\n\n**Status: 50% complete — 2 of 4 PR cells merged.**\n\n| Task',
    );
  });
  it('reports 0 of 0 when there are no tracker cells', () => {
    const out = recomputeStatusLine('## Tracker\n\nnothing\n', new Set(), def);
    expect(out).toContain('**Status: 0% complete — 0 of 0 PR cells merged.**');
  });
  it('returns the body unchanged when there is no tracker heading', () => {
    expect(recomputeStatusLine('# A\n\n## B\n', new Set(), def)).toBe('# A\n\n## B\n');
  });
});

describe('table detection matches GitHub rendering', () => {
  it('skips tables inside fenced code blocks (``` and ~~~)', () => {
    const doc = [
      '```md',
      '| A | B |',
      '|---|---|',
      '| fake | |',
      '```',
      '',
      '~~~',
      '| C | D |',
      '|---|---|',
      '| fake2 | |',
      '~~~',
      '',
      '| E | F |',
      '|---|---|',
      '| real | |',
      '',
    ].join('\n');
    expect(readCell(doc, { tableIndex: 0, rowIndex: 0, columnIndex: 0 })).toBe('real');
    expect(readCell(doc, { tableIndex: 1, rowIndex: 0, columnIndex: 0 })).toBeNull();
  });

  it('skips tables inside HTML comments', () => {
    const doc = [
      '<!--',
      '| A | B |',
      '|---|---|',
      '| hidden | |',
      '-->',
      '',
      '| E | F |',
      '|---|---|',
      '| real | |',
    ].join('\n');
    expect(readCell(doc, { tableIndex: 0, rowIndex: 0, columnIndex: 0 })).toBe('real');
  });

  it('skips blockquoted tables', () => {
    const doc = ['> | A | B |', '> |---|---|', '> | quoted | |', '', '| E | F |', '|---|---|', '| real | |'].join('\n');
    expect(readCell(doc, { tableIndex: 0, rowIndex: 0, columnIndex: 0 })).toBe('real');
  });

  it('detects a table without leading pipes and writeCell preserves other bytes', () => {
    const doc = ['intro', '', 'Task | PR', '--|--', 'one |  |', 'two | #2 ✅', ''].join('\n');
    expect(readCell(doc, { tableIndex: 0, rowIndex: 1, columnIndex: 1 })).toBe('#2 ✅');
    const out = writeCell(doc, { tableIndex: 0, rowIndex: 0, columnIndex: 1 }, '#1 📝');
    expect(out).toBe(doc.replace('one |  |', 'one | #1 📝 |'));
  });

  it('keeps a body row without a leading pipe inside the table', () => {
    const doc = ['| A | B |', '|---|---|', '| a | b |', 'c | d', '', 'after'].join('\n');
    expect(readCell(doc, { tableIndex: 0, rowIndex: 1, columnIndex: 1 })).toBe('d');
  });
});

describe('readColumnHeader', () => {
  it('returns the header text of the addressed column, or null when absent', () => {
    const doc = ['intro', '', '| Row | Plan | Server PR |', '|---|---|---|', '| A1 | x | |', '', 'Row | Web PR', '---|---', 'B1 |'].join('\n');
    expect(readColumnHeader(doc, { tableIndex: 0, columnIndex: 2 })).toBe('Server PR');
    expect(readColumnHeader(doc, { tableIndex: 1, columnIndex: 1 })).toBe('Web PR');
    expect(readColumnHeader(doc, { tableIndex: 0, columnIndex: 3 })).toBeNull();
    expect(readColumnHeader(doc, { tableIndex: 2, columnIndex: 0 })).toBeNull();
  });
});

describe('syncPrMarkers', () => {
  const body = [
    'Intro #5 📝 outside tracker',
    '',
    '## Progress Tracker',
    '',
    '| Task | PR |',
    '|---|---|',
    '| A | #1 📝 · #2 ✅ |',
    '| B | other/repo#3 🟡 open |',
    '| C | [#4](https://github.com/acme/app/pull/4) 📝 |',
    '| D | #9 📝 |',
  ].join('\n');
  const states = {
    'acme/app#1': 'merged', 'acme/app#2': 'merged', 'other/repo#3': 'closed', 'acme/app#4': 'open', 'acme/app#5': 'merged',
  } as const;

  it('rewrites stale markers inside the tracker table and leaves unknown PRs and text outside it alone', () => {
    expect(syncPrMarkers(body, states, { owner: 'acme', repo: 'app' }).split('\n')).toEqual([
      'Intro #5 📝 outside tracker',
      '',
      '## Progress Tracker',
      '',
      '| Task | PR |',
      '|---|---|',
      '| A | #1 ✅ · #2 ✅ |',
      '| B | other/repo#3 ❌ closed |',
      '| C | [#4](https://github.com/acme/app/pull/4) 🟡 |',
      '| D | #9 📝 |',
    ]);
  });

  it('returns the body unchanged when every marker is current', () => {
    const current = syncPrMarkers(body, states, { owner: 'acme', repo: 'app' });
    expect(syncPrMarkers(current, states, { owner: 'acme', repo: 'app' })).toBe(current);
  });
});

describe('readStatusLine', () => {
  const body = (status: string) => `## Background\n\nx\n\n## Progress tracker\n\n${status}\n\n### Part — v0\n| File | PR |\n|---|---|\n| a.rb | |\n`;

  it('reads the skill wording and hand-written variants', () => {
    expect(readStatusLine(body('**Status: 91% complete — 52 of 57 PR cells merged.**'))).toEqual({ completed: 52, total: 57 });
    expect(readStatusLine(body('**Status: 56% complete — 9 of 16 rows merged.**'))).toEqual({ completed: 9, total: 16 });
  });

  it('ignores a Status line without a merged count or outside the tracker', () => {
    expect(readStatusLine(body('**Status: in progress.**'))).toBeNull();
    expect(readStatusLine('**Status: 1 of 2 rows merged.**\n\n## Progress tracker\n')).toBeNull();
  });
});

describe('recomputeStatusLine with a rows-based Status line', () => {
  it('keeps the rows unit, counting unstarted rows and rows whose PRs are all merged', () => {
    const body = [
      '## Progress tracker',
      '',
      '**Status: 0% complete — 0 of 0 rows merged.**',
      '',
      '### Part — current',
      '| File | PR |',
      '|---|---|',
      '| a.rb | [#1](https://github.com/acme/app/pull/1) ✅ |',
      '| b.rb | [#2](https://github.com/acme/app/pull/2) 📝 |',
      '',
      '### Part — v0',
      '| File | PR |',
      '|---|---|',
      '| c.rb | [#3](https://github.com/acme/app/pull/3) ✅ |',
      '| d.rb | |',
    ].join('\n');
    const out = recomputeStatusLine(body, new Set(['acme/app#1', 'acme/app#3']), { owner: 'acme', repo: 'app' });
    expect(out).toContain('**Status: 50% complete — 2 of 4 rows merged.**');
  });
});
