// Which release tags a shapeless lock is re-baselined from: the lock's own version and the ones
// before it, and — when that tag is not fetched — the newest below it, never one above.

import { describe, expect, test } from 'bun:test';
import type { ApiSymbol } from './public-api-compat';
import { MIGRATION_TAG_DEPTH, staleDeclarations, tagsBelow } from './public-api-migrate';

const TAGS = ['v31.27.0', 'v31.25.0', 'v31.24.0', 'v31.23.0', 'v31.22.0', 'v31.21.0', 'v-dev'];

describe('public-api-migrate · tagsBelow', () => {
  test("the lock's own tag first, then the ones before it, as deep as the depth", () => {
    expect(tagsBelow(TAGS, '31.25.0')).toEqual(TAGS.slice(1, 1 + MIGRATION_TAG_DEPTH));
  });

  test('an unfetched tag starts at the newest tag below it, never above it', () => {
    expect(tagsBelow(TAGS, '31.26.0')[0]).toBe('v31.25.0');
  });

  test('a version below every tag, or no tags, is none', () => {
    expect(tagsBelow(TAGS, '1.0.0')).toEqual([]);
    expect(tagsBelow([], '31.25.0')).toEqual([]);
  });
});

describe('public-api-migrate · staleDeclarations', () => {
  const declared = (hash: string, local: ApiSymbol): ApiSymbol => ({
    hash,
    shape: { kind: 'declaration', keyword: 'type', head: 'h', locals: { ROWS: local } },
  });
  const literals = (hash = 'new'): ApiSymbol => ({
    hash,
    shape: { kind: 'literals', head: 'h', values: [] },
  });

  // A local the lock recorded as a bare hash cannot be judged; the tag that wrote the lock can
  // re-read it with today's shapes. Only for an entry that changed: the rest are never re-emitted.
  test('a changed entry the lock judged by its text, that now reads as a shape', () => {
    const lock = {
      '@x/core': {
        Port: declared('old', { hash: 'l1' }),
        Same: declared('same', { hash: 'l1' }),
        Unchanged: declared('same', { hash: 'l1' }),
        Judged: declared('old', { hash: 'l1', shape: { kind: 'literals', head: 'h', values: [] } }),
        Still: declared('old', { hash: 'l1' }),
      },
    };
    const tree = {
      '@x/core': {
        Port: literals(),
        Same: declared('same', { hash: 'l1' }),
        Unchanged: literals('same'),
        Judged: literals(),
        Still: declared('new', { hash: 'l2' }),
      },
    };
    expect([...staleDeclarations(lock, tree)]).toEqual([
      '@x/core\u0000Port',
      '@x/core\u0000Judged',
    ]);
  });
});
