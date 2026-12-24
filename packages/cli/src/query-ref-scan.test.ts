// Reading every `useQuery` ref out of an app's text: written inline, held in a const beside the
// call, or imported — with the file and line each fact is WRITTEN at, since that is the edit. What
// cannot be read is left out or marked `unread`, never guessed: a guess is a false finding.

import { describe, expect, test } from 'bun:test';
import type { SourceFile } from './app-boundaries';
import { queryRefUses } from './query-ref-scan';

const HOOK = "import { useQuery } from '@ultimat3/realtime';";
const file = (path: string, ...lines: string[]): SourceFile => ({ path, source: lines.join('\n') });
const ISLAND = 'apps/web/app/feed/feed.island.tsx';
const LIVE = 'apps/web/app/feed/live.ts';

describe('queryRefUses', () => {
  // A name is text of the app's own file. Run as a pattern, `(a+)+` also backtracks for seconds.
  test.each([
    [
      'the hook',
      "import { useQuery as (a+)+ } from '@ultimat3/realtime';",
      "aaa({ name: 'x' }, null);",
    ],
    [
      'the type',
      "import { QueryRef as (a+)+ } from '@ultimat3/realtime';",
      "const x: aaa = { name: 'x' };",
    ],
    ['a value', `${HOOK} import { (a+)+ as FEED } from './live';`, 'useQuery(FEED, null);'],
    [
      'half a group',
      "import { useQuery as ( } from '@ultimat3/realtime';",
      "aaa({ name: 'x' }, null);",
    ],
  ])(
    '%s under a name that is no identifier is matched as written, never as a pattern',
    (...[, bound, use]) => {
      const live = file(LIVE, "const aaa = { name: 'x' };");
      expect(queryRefUses([file(ISLAND, bound, use), live])).toEqual([]);
    },
  );

  test('a name written over two lines is no name: a finding is one line', () => {
    expect(queryRefUses([file(ISLAND, HOOK, 'useQuery({ name: `a', 'b` }, null);')])).toEqual([]);
  });

  test('an inline ref: its name, its live, its entity and the input keys', () => {
    const [use, ...rest] = queryRefUses([
      file(
        ISLAND,
        HOOK,
        'const feed = useQuery<FeedRow>(',
        "  { name: 'liveFeed', live: true, entity: 'posts' },",
        '  { orgId: props.orgId, limit },',
        ');',
      ),
    ]);
    expect(rest).toEqual([]);
    expect(use?.ref).toEqual({
      at: ISLAND,
      line: 3,
      name: { value: 'liveFeed', at: ISLAND, line: 3 },
      live: { value: true, at: ISLAND, line: 3 },
      entity: { value: 'posts', at: ISLAND, line: 3 },
    });
    expect(use?.input).toEqual({ at: ISLAND, line: 4, keys: ['orgId', 'limit'] });
  });

  test('a name imported from another module is read where it is written', () => {
    const uses = queryRefUses([
      file(
        ISLAND,
        HOOK,
        "import { LIVE_FEED as FEED } from './live';",
        'const feed = useQuery<Record<string, (a: number) => void>>({ name: FEED, live: true }, { orgId });',
      ),
      file(
        LIVE,
        "import type { Api } from '../../api';",
        '',
        "export const LIVE_FEED: keyof Api['queries'] = 'liveFeed';",
      ),
    ]);
    expect(uses.map((use) => use.ref.name)).toEqual([{ value: 'liveFeed', at: LIVE, line: 3 }]);
    expect(uses[0]?.ref.at).toBe(ISLAND);
  });

  test('a whole ref held in a const, through a re-export and an `as const`', () => {
    const uses = queryRefUses([
      file(ISLAND, HOOK, "import { FEED } from './refs';", 'useQuery(FEED, null);'),
      file('apps/web/app/feed/refs.ts', "export { FEED } from './live';"),
      file(LIVE, "export const FEED = { name: 'liveFeed', live: true } as const;"),
    ]);
    expect(uses).toEqual([
      {
        ref: {
          at: LIVE,
          line: 1,
          name: { value: 'liveFeed', at: LIVE, line: 1 },
          live: { value: true, at: LIVE, line: 1 },
        },
      },
    ]);
  });

  test('a const typed QueryRef counts with no call beside it: a wrapper hook takes it', () => {
    const uses = queryRefUses([
      file(
        LIVE,
        "import type { QueryRef } from '@ultimat3/realtime';",
        "export const FEED: QueryRef = { name: 'liveFeed', live: true };",
        "export const ORGS = { name: 'orgPosts' } satisfies QueryRef;",
      ),
    ]);
    expect(uses.map((use) => use.ref.name.value)).toEqual(['liveFeed', 'orgPosts']);
  });

  test('the hook under another local name is still the hook', () => {
    const uses = queryRefUses([
      file(
        ISLAND,
        "import { useQuery as read } from '@ultimat3/realtime';",
        "read({ 'name': `orgPosts` }, {});",
      ),
    ]);
    expect(uses.map((use) => use.ref.name.value)).toEqual(['orgPosts']);
  });

  test('a spread makes what is absent unread, never absent', () => {
    const [use] = queryRefUses([
      file(ISLAND, HOOK, "useQuery({ ...base, name: 'liveFeed' }, { ...shared, orgId });"),
    ]);
    expect(use?.ref.live).toBe('unread');
    expect(use?.ref.entity).toBe('unread');
    expect(use?.input).toBeUndefined();
  });

  test('a value that is computed is unread, and a ref whose name is computed is no ref', () => {
    const uses = queryRefUses([
      file(
        ISLAND,
        HOOK,
        "useQuery({ name: 'liveFeed', live: props.live }, input);",
        "useQuery({ name: prefix + 'Feed' }, input);",
        "useQuery({ name: 'live' + 'Feed' }, input);",
        'useQuery(props.ref, input);',
      ),
    ]);
    expect(uses.map((use) => [use.ref.name.value, use.ref.live])).toEqual([['liveFeed', 'unread']]);
  });

  test("a const inside a function is not read: another scope's name may shadow it", () => {
    const uses = queryRefUses([
      file(
        ISLAND,
        HOOK,
        'function a() {',
        "  const ref = { name: 'x' };",
        '}',
        'useQuery(ref, 1);',
      ),
    ]);
    expect(uses).toEqual([]);
  });

  test("another package's useQuery, a comment and a string are not refs", () => {
    const uses = queryRefUses([
      file(
        ISLAND,
        "import { useChannel } from '@ultimat3/realtime';",
        "import { useQuery } from '@acme/data';",
        "useQuery({ name: 'a' }, {});",
      ),
      file(
        LIVE,
        HOOK,
        "// useQuery({ name: 'b' }, {});",
        "const s = `useQuery({ name: 'c' }, {})`;",
      ),
      file(
        'apps/web/app/feed/types.ts',
        "import type { useQuery } from '@ultimat3/realtime';",
        'export type Hook = typeof useQuery;',
      ),
    ]);
    expect(uses).toEqual([]);
  });

  test('text that never closes ends the scan, whichever delimiter is open', () => {
    for (const tail of [
      'useQuery<Row',
      'useQuery(',
      'useQuery({',
      "useQuery({ name: 'a",
      "useQuery({ name: 'a', live: ",
      'useQuery({ name: `a',
      "useQuery({ name: 'a' }, { orgId",
      'useQuery({ ...',
    ]) {
      expect(() => queryRefUses([file(ISLAND, HOOK, tail)])).not.toThrow();
    }
    const cycle = queryRefUses([
      file(ISLAND, HOOK, "import { A } from './live';", 'useQuery(A, 1);'),
      file(LIVE, "export { A } from './feed.island';"),
    ]);
    expect(cycle).toEqual([]);
  });
});
