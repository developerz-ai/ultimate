// The breaking-entry plan, pure: the rows of a walkthrough's `### Entry by entry` table, marked by
// the codemods they name, and the search terms each surface yields. One test reads the real wiki.

import { describe, expect, test } from 'bun:test';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { wikiSection } from '@ultimat3/manifest';
import { breakingRows, markEntries, searchTerms } from './upgrade-breaking-plan';
import { compareVersions, sectionFor } from './upgrade-plan';

const SECTION = [
  '## 31.x → 32.0.0, entry by entry',
  '',
  '### The upgrade, top to bottom',
  '',
  '| # | Do | What you see | Entries |',
  '|---|---|---|---|',
  '| 1 | commit, then upgrade | dirty tree | — |',
  '',
  '### Entry by entry',
  '',
  '| # | Surface | Costs you an edit if |',
  '|---|---|---|',
  '| 1 | `recountSql` (`@ultimat3/db`) | you import them: TS2305 |',
  '| 2 | `a \\| b` pipes | escaped `x \\| y` stays one cell |',
  '| 3 | Solid 2 | `solid-2-pins` and `solid-2-imports` do it; `old-mod` is not this span |',
  '',
  '### Not breaking, but you will see it',
  '',
  '| 9 | not | an entry |',
].join('\n');

const span =
  (from: string, to: string) =>
  (version: string): boolean =>
    compareVersions(version, from) > 0 && compareVersions(version, to) <= 0;

describe('breakingRows', () => {
  test('reads only the Entry by entry table, in page order, an escaped pipe kept in its cell', () => {
    expect(breakingRows(SECTION)).toEqual([
      { entry: 1, surface: '`recountSql` (`@ultimat3/db`)', step: 'you import them: TS2305' },
      { entry: 2, surface: '`a | b` pipes', step: 'escaped `x | y` stays one cell' },
      {
        entry: 3,
        surface: 'Solid 2',
        step: '`solid-2-pins` and `solid-2-imports` do it; `old-mod` is not this span',
      },
    ]);
  });

  test('a section with no table (a major below 23) has no rows', () => {
    expect(breakingRows('## 4.x → 5.0.0, entry by entry\n\n### 1. a heading\n\nprose\n')).toEqual(
      [],
    );
  });

  // The page an installed CLI ships: 31.x → 32.0.0 has 27 rows, each once and in order.
  test('the shipped 32.0.0 walkthrough lists every entry once, ordered', async () => {
    const page = await Bun.file(join(import.meta.dir, '../../../wiki/Upgrading.md')).text();
    const anchor = sectionFor(32).local.split('#')[1] ?? '';
    const rows = breakingRows(wikiSection(page, anchor) ?? '');
    expect(rows.map((row) => row.entry)).toEqual(Array.from({ length: 27 }, (_, i) => i + 1));
  });
});

describe('markEntries', () => {
  const codemods = [
    { id: 'solid-2-pins', since: '32.0.0' },
    { id: 'solid-2-imports', since: '32.0.0' },
    { id: 'old-mod', since: '31.10.0' },
  ];

  test('a row naming a codemod the span runs is carried by it; any other row is a hand step', () => {
    const entries = markEntries(
      breakingRows(SECTION),
      codemods,
      span('31.49.0', '32.1.1'),
      '32.1.1',
    );
    expect(entries.map(({ entry, carriedBy, codemods: ids }) => [entry, carriedBy, ids])).toEqual([
      [1, 'manual', []],
      [2, 'manual', []],
      [3, 'codemod', ['solid-2-pins', 'solid-2-imports']],
    ]);
  });

  // A hop's codemods are the TARGET CLI's list (`upgrade-gate-codemods.ts`): one first released
  // after the target is not in it, whatever migration boundary its `since` names.
  test('a codemod first released after the hop target carries nothing on that hop', () => {
    const late = [{ id: 'solid-2-pins', since: '32.0.0', shippedIn: '32.1.2' }];
    const to = (target: string) =>
      markEntries(breakingRows(SECTION), late, span('31.49.0', target), target).at(-1)?.carriedBy;
    expect(to('32.1.1')).toBe('manual');
    expect(to('32.1.2')).toBe('codemod');
  });

  test('a named codemod outside the span carries nothing', () => {
    const entries = markEntries(
      breakingRows(SECTION),
      codemods,
      span('32.0.0', '32.1.1'),
      '32.1.1',
    );
    expect(entries.at(-1)?.carriedBy).toBe('manual');
  });
});

describe('searchTerms', () => {
  test('camelCase and CONSTANT_CASE names, never short words, package names or X_ codes', () => {
    expect(searchTerms('`db.<table>.updateWhere` / `deleteWhere` (`@ultimat3/entity`)')).toEqual([
      'updateWhere',
      'deleteWhere',
    ]);
    expect(searchTerms('`step.run` output (`@ultimat3/jobs`)')).toEqual([]);
    expect(searchTerms('`X_BOUNDARY_DEV_IMPORT` (`@ultimat3/cli`)')).toEqual([]);
    expect(searchTerms('`ERROR_DOCS_URL` and error `docs`')).toEqual(['ERROR_DOCS_URL']);
    expect(searchTerms('`buildSitemap({ now })` and `buildSitemap`')).toEqual(['buildSitemap']);
  });
});
