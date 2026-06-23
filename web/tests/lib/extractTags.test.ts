import { describe, expect, it } from 'vitest';
import { NONE_TAG, effectiveTags, extractTags } from '../../src/lib/extractTags.js';

describe('extractTags', () => {
  it('extracts a single leading bracket tag', () => {
    expect(extractTags('[V1->V2] Rename V0::Review id/employee_id/...')).toEqual(['V1->V2']);
  });

  it('extracts multiple contiguous tags', () => {
    expect(extractTags('[API-SYNC][FF-ON] Enable widget_flow_refactor'))
      .toEqual(['API-SYNC', 'FF-ON']);
  });

  it('returns empty for titles with no tags', () => {
    expect(extractTags('Plain title without tags')).toEqual([]);
  });

  it('tolerates whitespace around and between tags', () => {
    expect(extractTags('  [FOO]  [BAR] body')).toEqual(['FOO', 'BAR']);
  });

  it('does not pick up bracketed text later in the title', () => {
    expect(extractTags('WIP: rename [Foo] bar')).toEqual([]);
  });

  it('handles null/undefined/empty titles safely', () => {
    expect(extractTags(null)).toEqual([]);
    expect(extractTags(undefined)).toEqual([]);
    expect(extractTags('')).toEqual([]);
  });

  it('skips empty-content brackets', () => {
    expect(extractTags('[]  body')).toEqual([]);
    expect(extractTags('[FOO][] body')).toEqual(['FOO']);
  });
});

describe('effectiveTags', () => {
  it('returns extracted tags when present', () => {
    expect(effectiveTags('[FOO][BAR] body')).toEqual(['FOO', 'BAR']);
  });

  it('returns the NONE sentinel when no tags', () => {
    expect(effectiveTags('Plain title')).toEqual([NONE_TAG]);
    expect(effectiveTags('')).toEqual([NONE_TAG]);
    expect(effectiveTags(null)).toEqual([NONE_TAG]);
  });
});
