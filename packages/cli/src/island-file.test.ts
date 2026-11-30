// The one rule every reader of an island `src` resolves it by.

import { describe, expect, test } from 'bun:test';
import { islandFileOf } from './island-file';

describe('islandFileOf', () => {
  test('a relative src is the route file’s neighbour', () => {
    expect(islandFileOf('apps/web/app/feed/page.tsx', './feed.island.tsx')).toBe(
      'apps/web/app/feed/feed.island.tsx',
    );
    expect(islandFileOf('apps/web/app/feed/page.tsx', '../../shared/x.island.tsx')).toBe(
      'apps/web/shared/x.island.tsx',
    );
  });

  test('a rooted src is the same file from every route', () => {
    for (const route of ['apps/web/app/feed/page.tsx', 'apps/web/site/page.tsx']) {
      expect(islandFileOf(route, '~/apps/web/shared/palette.island.tsx')).toBe(
        'apps/web/shared/palette.island.tsx',
      );
    }
  });

  // A leading `/` kept its meaning: the route's own directory, as a POSIX join reads it.
  test('a src with a leading slash is still the route file’s neighbour', () => {
    expect(islandFileOf('apps/web/site/page.tsx', '/counter.island.tsx')).toBe(
      'apps/web/site/counter.island.tsx',
    );
  });
});
