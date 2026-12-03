import { describe, it, expect } from 'vitest';
import { isAutoViewed } from '../../src/lib/autoViewed.js';

describe('isAutoViewed', () => {
  it('matches .rbi files by default', () => {
    expect(isAutoViewed('sorbet/rbi/dsl/user.rbi')).toBe(true);
    expect(isAutoViewed('app/models/user.rb')).toBe(false);
    expect(isAutoViewed('docs/rbi.md')).toBe(false);
  });

  it('uses the given patterns, and global regexes match every call', () => {
    const patterns = [/\.lock$/g, /^db\/schema\.rb$/];
    expect(isAutoViewed('Gemfile.lock', patterns)).toBe(true);
    expect(isAutoViewed('Gemfile.lock', patterns)).toBe(true);
    expect(isAutoViewed('db/schema.rb', patterns)).toBe(true);
    expect(isAutoViewed('x.rbi', patterns)).toBe(false);
  });
});
