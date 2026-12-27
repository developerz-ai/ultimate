// Single responsibility: a `scoped()` policy's predicate is composed into the read BEFORE the page
// is cut, so a viewer with hidden rows ahead of their visible ones still gets a full page — and the
// JS rule, the authority, still runs on every row the source returns.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { isolateTiers, lruTier, registerTier, resetTiers } from '@ultimat3/cache';
import {
  configureCursorSigning,
  ctxOf,
  resetCursorSigning,
  resetInstrumentation,
  subscribe,
  userActor,
} from '@ultimat3/core';
import type { Actor as PolicyActor, ScopeCondition, ScopeNode } from '@ultimat3/policy';
import { and, can, scoped } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { paginate } from './pagination';
import { ROW_RULE_UNASKED, resetPolicyWarnings } from './policy-warnings';
import { query } from './query';
import { runQuery, sourceFor } from './read';
import { resetQueries } from './registry';
import { matchesFilters } from './shape';
import type { RowWindow, SqlSource } from './source';
import { from, isAfterKey } from './source';

// The signing secret is process state: configured here and left, the next file on a shared
// worker no longer signs with the dev key, and `dev-secrets.test.ts`'s refusal never fires.
afterAll(() => resetCursorSigning());

interface Row {
  readonly id: string;
  readonly orgId: string;
  readonly rank: number;
  readonly hidden: boolean;
}

const pad = (n: number): string => String(n).padStart(3, '0');
/** Twenty org-b rows FIRST in the order, then twenty org-a rows: the over-fetch worst case. */
const ALL: readonly Row[] = Array.from({ length: 40 }, (_, index) => ({
  id: `r${pad(index)}`,
  orgId: index < 20 ? 'org-b' : 'org-a',
  rank: index,
  hidden: index === 25,
}));

const reader = (orgId: string): PolicyActor => ({
  ...userActor({ id: `u-${orgId}`, orgId }),
  permissions: ['post:read'],
});
const ctxFor = (orgId: string) => ctxOf({ actor: reader(orgId) });

/** The rule: the row's org is the reader's, and a hidden row is nobody's. Row-less: the gate. */
const rule = can<unknown, Row>(
  'post:read',
  ({ actor, row }) => row === null || (row.orgId === actor?.orgId && !row.hidden),
);
/** The rule's exact projection: the reader's org, never a hidden row. */
const byOrg = scoped(rule, (actor): readonly ScopeCondition<Row>[] => [
  { column: 'hidden', op: 'eq', value: false },
  { column: 'orgId', op: 'eq', value: actor?.orgId },
]);

/** A repository-shaped provider: pushes the filters, the cursor and the window down. */
const pushedDown =
  (seen: RowWindow[] = []) =>
  (window: RowWindow): readonly Row[] => {
    seen.push(window);
    const after = window.after;
    return ALL.filter((row) => matchesFilters(row, window.filters, () => undefined))
      .filter((row) => after === null || isAfterKey(row, after, window.order, () => undefined))
      .slice(0, window.limit ?? ALL.length);
  };

const feed = (policy = byOrg, provider = pushedDown()) =>
  query({
    input: t.object({}),
    policy,
    sql: () => from<Row>('scoped_rows', provider).orderBy('rank'),
  }).named('scopedFeed');

let restoreTiers: (() => void) | undefined;

beforeEach(() => {
  resetQueries();
  configureCursorSigning('test-secret');
  restoreTiers?.();
  restoreTiers = isolateTiers();
  resetTiers();
  registerTier(lruTier());
});

afterAll(() => {
  restoreTiers?.();
});

describe('a scoped policy composed into the read', () => {
  test('a full page when hidden rows precede the visible ones', async () => {
    const page = await paginate(feed(), {}, { first: 10, ctx: ctxFor('org-a') });

    expect(page.rows.map((row) => row.id)).toEqual([
      'r020',
      'r021',
      'r022',
      'r023',
      'r024',
      'r026',
      'r027',
      'r028',
      'r029',
      'r030',
    ]);
    expect(page.nextCursor).not.toBeNull();
  });

  test('the provider is handed the scope as a filter', async () => {
    const seen: RowWindow[] = [];
    await paginate(feed(byOrg, pushedDown(seen)), {}, { first: 5, ctx: ctxFor('org-b') });

    expect(seen[0]?.filters).toEqual([
      { column: 'hidden', op: '=', value: false },
      { column: 'orgId', op: '=', value: 'org-b' },
    ]);
  });

  test('and() over a scoped clause narrows the read by that clause’s scope', async () => {
    const seen: RowWindow[] = [];
    const both = and(can<unknown, Row>('post:read'), byOrg);
    const rows = await runQuery(feed(both, pushedDown(seen)), {}, { ctx: ctxFor('org-a') });

    expect(rows.length).toBe(19);
    expect(rows.every((row) => (row as Row).orgId === 'org-a')).toBe(true);
    expect(seen[0]?.filters).toHaveLength(2);
  });

  test('the rule still runs on every returned row', async () => {
    // A scope WIDER than its rule — every row of the org, hidden or not: the rule drops `r025`.
    const orgOnly = scoped(rule, (actor): readonly ScopeCondition<Row>[] => [
      { column: 'orgId', op: 'eq', value: actor?.orgId },
    ]);
    const rows = await runQuery(feed(orgOnly), {}, { ctx: ctxFor('org-a') });

    expect(rows.map((row) => (row as Row).id)).not.toContain('r025');
    expect(rows.length).toBe(19);
  });

  test('a scope that admits a row the rule refuses still never serves it', async () => {
    const wide = scoped(rule, (): readonly ScopeCondition<Row>[] => []);
    const rows = await runQuery(feed(wide), {}, { ctx: ctxFor('org-b') });

    expect(rows.every((row) => (row as Row).orgId === 'org-b')).toBe(true);
    expect(rows.length).toBe(20);
  });

  test('a cache shared across actors is keyed per actor once a scope decides the rows', async () => {
    const target = query({
      input: t.object({}),
      policy: byOrg,
      cache: { tags: [{ entity: 'scoped_rows' }], scope: 'global', ttlMs: 60_000 },
      sql: () => from<Row>('scoped_rows', pushedDown()).orderBy('rank'),
    }).named('scopedCached');

    const a = await runQuery(target, {}, { ctx: ctxFor('org-a') });
    const b = await runQuery(target, {}, { ctx: ctxFor('org-b') });

    expect(a.every((row) => (row as Row).orgId === 'org-a')).toBe(true);
    expect(b.every((row) => (row as Row).orgId === 'org-b')).toBe(true);
  });

  test('an unenforced build composes no scope: it has no subject to scope by', async () => {
    const source = await sourceFor(
      feed(),
      {},
      { ctx: ctxFor('org-a'), unenforced: 'explain prints the shape' },
    );

    expect(source.toSQL().sql).toBe('select * from "scoped_rows" order by "rank" asc nulls last');
  });

  describe('a via hop, which only the statement can answer', () => {
    const friends = scoped(can<unknown, Row>('post:read'), (actor): readonly ScopeNode<Row>[] => [
      {
        via: { column: 'orgId', entity: 'friends', target: 'orgId' },
        where: [{ column: 'userId', op: 'eq', value: actor?.id }],
      },
    ]);
    const read = (provider: (window: RowWindow) => readonly Row[]) =>
      runQuery(feed(friends, provider), {}, { ctx: ctxFor('org-a') });
    const kept: unknown[] = [];

    test.each<[string, (window: RowWindow) => unknown]>([
      ['copied', (window) => ({ ...window })],
      ['taken out', ({ nodes }) => nodes],
      ['handed on', (window) => kept.push(window.nodes)],
      ['compared with nothing', (window) => window.nodes === undefined],
      ['counted', (window) => window.nodes?.length],
    ])('is not applied by a function that had the nodes %s', async (_how, look) => {
      const rows = read((window) => {
        look(window);
        return ALL;
      });
      await expect(rows).rejects.toBeUltimateError('X_QUERY_SCOPE_UNCOMPOSABLE');
    });

    test.each<[string, (nodes: NonNullable<RowWindow['nodes']>) => number]>([
      ['each of them', (nodes) => nodes.reduce((sum) => sum + 1, 0)],
      ['an iterator', (nodes) => [...nodes].length],
      ['the first', ([first]) => Number(first !== undefined)],
      ['an index', (nodes) => Number(nodes[0] !== undefined)],
    ])('is taken for applied by one that looked at %s', async (_how, look) => {
      const rows = await read(({ nodes = [] }) => (look(nodes) === 1 ? ALL.slice(0, 2) : ALL));
      expect(rows).toHaveLength(2);
    });

    test('is taken for applied by one that says so, and by no other that only counts them', async () => {
      const counts = (options?: { readonly appliesNodes: boolean }) => {
        resetQueries();
        const provider = ({ nodes }: RowWindow): readonly Row[] =>
          nodes?.length === 1 ? ALL.slice(0, 2) : ALL;
        const target = query({
          input: t.object({}),
          policy: friends,
          sql: () => from<Row>('scoped_rows', provider, options).orderBy('rank').limit(10),
        }).named('counts');
        return runQuery(target, {}, { ctx: ctxFor('org-a') });
      };
      expect(await counts({ appliesNodes: true })).toHaveLength(2);
      for (const said of [undefined, { appliesNodes: false }]) {
        await expect(counts(said)).rejects.toBeUltimateError('X_QUERY_SCOPE_UNCOMPOSABLE');
      }
    });

    test('and a list has nothing to apply them in, whatever is said of it', async () => {
      const said = { appliesNodes: true };
      const hop: ScopeNode = {
        via: { column: 'orgId', entity: 'friends', target: 'orgId' },
        where: [{ column: 'userId', op: 'eq', value: 'u1' }],
      };
      // @ts-expect-error the word is a function's to give
      const listed = from<Row>('scoped_rows', ALL, said);
      await expect(listed.whereNode(hop).execute()).rejects.toBeUltimateError(
        'X_QUERY_SCOPE_UNCOMPOSABLE',
      );
      // It is kept through the chain, and so is the refusal.
      await expect(
        listed.whereNode(hop).orderBy('rank').limit(2).total().execute(),
      ).rejects.toThrow('a list of rows');
      const target = query({ input: t.object({}), policy: friends, sql: () => listed });
      const reading = runQuery(target.named('listed'), {}, { ctx: ctxFor('org-a') });
      await expect(reading).rejects.toBeUltimateError('X_QUERY_SCOPE_UNCOMPOSABLE');
      // With no hop there is nothing to refuse, and a function is taken at its word as before.
      expect(await listed.execute()).toHaveLength(ALL.length);
      const provided = from<Row>('scoped_rows', () => ALL.slice(0, 2), said);
      expect(await provided.whereNode(hop).execute()).toHaveLength(2);
    });

    test('and with no hop to watch the window is plain data, which a function may clone', async () => {
      const either = scoped(can<unknown, Row>('post:read'), (): readonly ScopeNode<Row>[] => [
        { or: [{ column: 'rank', op: 'lt', value: 3 }] },
      ]);
      for (const [policy, held] of [
        [byOrg, 0],
        [either, 1],
      ] as const) {
        resetQueries();
        let cloned: RowWindow | undefined;
        const target = feed(policy, (window) => {
          cloned = structuredClone(window);
          return ALL;
        });
        await runQuery(target, {}, { ctx: ctxFor('org-a') });
        expect(cloned?.nodes).toHaveLength(held);
      }
    });

    test('and the refusal never says to take the scope off', async () => {
      const refused = await read(() => ALL).catch((error: unknown) => error);
      const { fix } = refused as { readonly fix: string };
      expect(fix).toContain('.andWhereNode(node)');
      expect(fix).not.toContain('drop');
    });
  });

  test('a download applies no scope, and says so once whether or not its rule reads a row', async () => {
    const onInput = can<unknown, Row>('post:read');
    const download = (name: string, policy: typeof onInput) =>
      query({
        input: t.object({}),
        policy,
        download: {
          handle: async () => ({
            body: new Uint8Array([1]),
            contentType: 'application/octet-stream',
            filename: 'rows.bin',
          }),
        },
      }).named(name);
    const said: unknown[] = [];
    resetPolicyWarnings();
    subscribe('log.record', ({ payload }) => {
      if (payload.message === ROW_RULE_UNASKED) said.push(payload.fields['query']);
    });
    const narrowed = scoped(onInput, (actor): readonly ScopeCondition<Row>[] => [
      { column: 'orgId', op: 'eq', value: actor?.orgId },
    ]);
    const target = download('scopedFile', narrowed);
    for (let call = 0; call < 2; call += 1) await target({}, { ctx: ctxFor('org-a') });
    await download('plainFile', onInput)({}, { ctx: ctxFor('org-a') });
    // A read under the same policy is narrowed by it.
    await runQuery(feed(narrowed), {}, { ctx: ctxFor('org-a') });
    resetInstrumentation();
    expect(said).toEqual(['scopedFile']);
  });

  /** A source an app wrote itself: it takes no predicate. */
  const opaque: SqlSource<Row> = {
    toSQL: () => ({ sql: 'select 1', params: [] }),
    execute: async () => ALL,
    shape: () => ({
      entity: 'scoped_rows',
      filters: [],
      orderBy: [],
      limit: null,
      unsupported: [],
    }),
  };

  test('a scope of nothing asks nothing of the source, and the rule still runs on every row', async () => {
    const everything = scoped(rule, (): readonly ScopeCondition<Row>[] => []);
    for (const policy of [everything, and(can<unknown, Row>('post:read'), everything)]) {
      resetQueries();
      const target = query({ input: t.object({}), policy, sql: () => opaque }).named('scopedOpen');
      const rows = await runQuery(target, {}, { ctx: ctxFor('org-a') });
      // The rows of the other org and the hidden one are the rule's to refuse.
      expect(rows.length).toBe(19);
      expect(rows.every((row) => (row as Row).orgId === 'org-a')).toBe(true);
    }
  });

  test('a scope over a source that cannot take a predicate is refused, not dropped', async () => {
    const target = query({ input: t.object({}), policy: byOrg, sql: () => opaque }).named(
      'scopedOpaque',
    );

    try {
      await runQuery(target, {}, { ctx: ctxFor('org-a') });
      expect.unreachable('a scope the source cannot take must refuse the read');
    } catch (error) {
      expect((error as { code?: unknown }).code).toBe('X_QUERY_SCOPE_UNCOMPOSABLE');
    }
  });
});
