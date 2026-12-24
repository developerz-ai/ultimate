import { describe, expect, test } from 'bun:test';
import { SUPERSEDED_WORKAROUNDS } from './superseded';

describe('unit · the superseded-workaround table', () => {
  test('ids are unique and kebab-case: a CHANGELOG line names one', () => {
    const ids = SUPERSEDED_WORKAROUNDS.map((row) => row.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  });

  test('every row names the release that shipped its replacement', () => {
    for (const row of SUPERSEDED_WORKAROUNDS) expect(row.shippedIn).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test('every row matches on comment text or on code: at least one pattern, never a global flag', () => {
    for (const row of SUPERSEDED_WORKAROUNDS) {
      const { pattern } = row;
      const noted = 'comment' in pattern ? [...pattern.comment, pattern.near] : [];
      const patterns = 'code' in pattern ? [pattern.code] : noted;
      if ('comment' in pattern) expect(pattern.comment.length).toBeGreaterThan(0);
      // `g` keeps `lastIndex` between `test` calls: the second file would miss the first's hit.
      for (const each of [...patterns, pattern.files]) expect(each?.global ?? false).toBe(false);
    }
  });

  test('every fix opens with a command or code to paste', () => {
    for (const row of SUPERSEDED_WORKAROUNDS) {
      // A command, a field, a JSX element, an env line, a TOML line or a call: each pastes as is.
      expect(row.fix).toMatch(
        /^(?:x [a-z]|[a-z]+: '|<[A-Z]|export [A-Z_]+=|\[[a-z]+\] |[a-z][\w.<>]*\()/,
      );
    }
  });
});
