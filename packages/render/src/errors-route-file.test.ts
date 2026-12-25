// The file a render fix names: a dynamic page is a real path, and an author's `$(…)` never runs.

import { describe, expect, test } from 'bun:test';
import { routeFileArg } from './errors';

describe('routeFileArg', () => {
  test('a dynamic page and a route group travel, quoted', () => {
    for (const file of [
      'apps/web/app/bookings/[id]/page.test.ts',
      'apps/web/site/docs/[...slug]/page.tsx',
      'apps/web/app/(account)/settings/page.tsx',
    ]) {
      expect(routeFileArg(file, '<file>')).toBe(`'${file}'`);
    }
    expect(routeFileArg('apps/web/app/posts/page.tsx', '<file>')).toBe(
      'apps/web/app/posts/page.tsx',
    );
  });

  test('only a whole folder name does: anything else a shell reads is the placeholder', () => {
    for (const file of ['a(id)', '(id', '[a-z]*', '$(id)/page.tsx', "(a'b)/x", '(a b)/x', '`id`']) {
      expect(routeFileArg(file, '<file>')).toBe('<file>');
    }
  });
});
