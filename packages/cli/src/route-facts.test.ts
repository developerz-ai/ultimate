// Where an origin map points: what a reader is told, and which of it is a file a finding may be `at`.

import { describe, expect, test } from 'bun:test';
import { fileOf, filesOf } from './route-facts';

const PAGE = 'apps/web/app/(team)/members/page.tsx';

describe('unit · the places an origin map names', () => {
  test('each once, without its line, and never a derived value', () => {
    expect(
      filesOf({
        render: `${PAGE}:3`,
        policy: `${PAGE}:9`,
        cache: 'gate from @acme/routes',
        budget: 'default',
      }),
    ).toEqual([PAGE, 'gate from @acme/routes']);
  });

  test.each([
    ['a file', PAGE, PAGE],
    ['a call the source cannot follow', `groups.member() at ${PAGE}`, PAGE],
    ["a package's function", 'memberRoute() from @acme/routes', undefined],
    ["a package's constant", 'gate from @acme/routes or @acme/ui', undefined],
    [
      'a folder whose name reads like either',
      'apps/x from y/f() at z.ts',
      'apps/x from y/f() at z.ts',
    ],
  ])('%s', (_, place, file) => {
    expect(fileOf(place)).toBe(file);
  });
});
