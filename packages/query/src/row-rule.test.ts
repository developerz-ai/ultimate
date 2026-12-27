// Single responsibility: a `live: true` read asks its row rule about every row on every enforced
// read — HTTP, MCP, a server call and `page()` — so each surface serves the rows the live one does.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { isolateTiers, lruTier, registerTier, resetTiers } from '@ultimat3/cache';
import {
  configureCursorSigning,
  ctxOf,
  decodeCursor,
  resetCursorSigning,
  userActor,
} from '@ultimat3/core';
import type { Policy } from '@ultimat3/policy';
import { can, canActor, scoped } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { RULE_REFILL_WINDOWS } from './page-window';
import type { Page } from './pagination';
import { paginate } from './pagination';
import { query, queryHash } from './query';
import { runQuery, sourceFor } from './read';
import { registerQuery, resetQueries } from './registry';
import { readAnswer } from './single-answer';
import type { SqlSource } from './source';
import { from } from './source';

// The signing secret is process state: configured here and left, the next file on a shared
// worker no longer signs with the dev key, and `dev-secrets.test.ts`'s refusal never fires.
afterAll(() => resetCursorSigning());

interface Draft {
  readonly id: string;
  readonly ownerId: string;
  readonly rank: number;
}

const LIMIT = 40;
const pad = (n: number): string => String(n).padStart(3, '0');
/** `me` owns the last three of forty: a page of one meets a long run of rows the rule refuses. */
const ROWS: readonly Draft[] = Array.from({ length: LIMIT }, (_, index) => ({
  id: `d${pad(index)}`,
  ownerId: index >= LIMIT - 3 ? 'me' : 'other',
  rank: index,
}));
const MINE = ['d037', 'd038', 'd039'];

const actorOf = (id: string, roles: readonly string[] = []) => ({
  ...userActor({ id, orgId: 'org-a', roles }),
  permissions: ['post:read'],
});
const ctxFor = (id: string, roles: readonly string[] = []) => ctxOf({ actor: actorOf(id, roles) });

/** What the rule was asked about, `null` for the admission. */
let asked: (string | null)[] = [];
const ownOnly = can<unknown, Draft>('post:read', ({ actor, row }) => {
  asked.push(row?.id ?? null);
  return row === null || row.ownerId === actor?.id;
});

interface Declared {
  readonly policy?: Policy<unknown, Draft>;
  readonly live?: boolean;
  readonly single?: boolean;
  readonly shared?: 'tenant' | 'global';
  readonly sql?: () => SqlSource<Draft>;
}

let reads = 0;
const rowsOf = () =>
  from<Draft>('drafts', () => {
    reads += 1;
    return ROWS;
  })
    .orderBy('rank')
    .limit(LIMIT);

const drafts = (declared: Declared = {}) =>
  registerQuery(
    'drafts',
    query({
      input: t.object({}),
      policy: declared.policy ?? ownOnly,
      live: declared.live ?? true,
      single: declared.single ?? false,
      ...(declared.shared === undefined
        ? {}
        : { cache: { tags: [{ entity: 'drafts' }], scope: declared.shared, ttlMs: 60_000 } }),
      sql: declared.sql ?? rowsOf,
    }),
  );

const ids = (rows: readonly object[]): string[] => rows.map((row) => (row as Draft).id);

async function walk(target: ReturnType<typeof drafts>, first: number): Promise<Page<object>[]> {
  const pages: Page<object>[] = [];
  let after: string | undefined;
  for (let guard = 0; guard < 50; guard += 1) {
    const page = await paginate(
      target,
      {},
      { first, ctx: ctxFor('me'), ...(after === undefined ? {} : { after }) },
    );
    pages.push(page);
    if (page.nextCursor === null) return pages;
    after = page.nextCursor;
  }
  return expect.unreachable('the listing never ended');
}

let restoreTiers: (() => void) | undefined;
beforeEach(() => {
  resetQueries();
  asked = [];
  reads = 0;
  configureCursorSigning('test-secret');
  restoreTiers?.();
  restoreTiers = isolateTiers();
  resetTiers();
  registerTier(lruTier());
});
afterAll(() => restoreTiers?.());

describe('a live read asks its row rule on every surface', () => {
  test.each(['server', 'http', 'mcp'] as const)('%s serves the admitted rows', async (surface) => {
    expect(ids(await runQuery(drafts(), {}, { ctx: ctxFor('me'), surface }))).toEqual(MINE);
    // The admission first, with no row, then every row in turn. The first it refuses and the first it
    // admits are read once more, for the columns the rule wants and the row lacks.
    expect(asked[0]).toBeNull();
    expect([...new Set(asked.slice(1))]).toEqual(ids(ROWS));
    expect(asked.length).toBe(1 + LIMIT + 2);
  });

  test('a source handed out — what the MCP tool of a single read executes — does too', async () => {
    const source = await sourceFor(drafts(), {}, { ctx: ctxFor('me'), surface: 'mcp' });
    expect(ids(await source.execute())).toEqual(MINE);
  });

  test('a hand-written source is asked about as from() is', async () => {
    const opaque = (): SqlSource<Draft> => ({
      toSQL: () => ({ sql: 'select 1', params: [] }),
      execute: async () => ROWS,
      shape: () => rowsOf().shape(),
    });
    const target = drafts({ sql: opaque });
    expect(ids(await runQuery(target, {}, { ctx: ctxFor('me') }))).toEqual(MINE);
    expect((await walk(target, 2)).map((page) => ids(page.rows))).toEqual([
      ['d037', 'd038'],
      ['d039'],
    ]);
  });

  test('a single read of a refused row answers not found, as an absent one does', async () => {
    const target = drafts({ single: true });
    const rows = await runQuery(target, {}, { ctx: ctxFor('nobody') });
    expect(rows).toEqual([]);
    try {
      readAnswer(target, rows);
      expect.unreachable('a refused row must answer as an absent one');
    } catch (error) {
      expect((error as { code?: unknown }).code).toBe('X_NOT_FOUND');
    }
  });

  test('an unenforced build has no subject, so its rows are left as read', async () => {
    const source = await sourceFor(
      drafts(),
      {},
      { ctx: ctxFor('me'), unenforced: 'the shared window' },
    );
    expect((await source.execute()).length).toBe(LIMIT);
  });

  test('a read that is not live keeps its rows: `sql` narrows it', async () => {
    const rows = await runQuery(drafts({ live: false }), {}, { ctx: ctxFor('me') });
    expect(rows.length).toBe(LIMIT);
  });
});

describe('a page of a live read', () => {
  test('is a full page of admitted rows however many were refused before them', async () => {
    const page = await paginate(drafts(), {}, { first: 1, ctx: ctxFor('me') });
    expect(ids(page.rows)).toEqual(['d037']);
    expect(page.hasMore).toBe(true);
    expect(LIMIT - 3).toBeGreaterThan((RULE_REFILL_WINDOWS + 1) * 2);
  });

  test('every admitted row is reached once, in order, and the last page ends the listing', async () => {
    const target = drafts();
    for (const first of [1, 2, 3, 10]) {
      const pages = await walk(target, first);
      expect(pages.flatMap((page) => ids(page.rows))).toEqual(MINE);
      expect(pages.length).toBe(Math.ceil(MINE.length / first));
    }
  });

  test('refused rows after the last admitted one are no further page', async () => {
    const stored = ROWS.map((row) => ({ ...row, ownerId: row.rank < 3 ? 'me' : 'other' }));
    const target = drafts({
      sql: () => from<Draft>('drafts', stored).orderBy('rank').limit(LIMIT),
    });
    for (const first of [1, 3, 10]) {
      const pages = await walk(target, first);
      expect(pages.flatMap((page) => ids(page.rows))).toEqual(['d000', 'd001', 'd002']);
      expect(pages.length).toBe(Math.ceil(3 / first));
    }
  });

  test('what is left of its limit is all a page serves, whatever came into the read since', async () => {
    const mine = (id: string, rank: number): Draft => ({ id, ownerId: 'me', rank });
    let stored = Array.from({ length: 12 }, (_, at) => mine(`d${pad(at)}`, at));
    const target = drafts({
      sql: () =>
        from<Draft>('drafts', () => stored)
          .orderBy('rank')
          .limit(10),
    });
    const page = await paginate(target, {}, { first: 9, ctx: ctxFor('me') });
    expect(ids(page.rows)).toHaveLength(9);
    // A row the caller was served is deleted, so two are now after the cursor and within the limit.
    stored = stored.slice(1);
    const rest = { first: 5, after: page.nextCursor ?? '', ctx: ctxFor('me') };
    const last = await paginate(target, {}, rest);
    expect(ids(last.rows)).toEqual(['d009']);
    expect(last.hasMore).toBe(false);
  });

  test('asks its rule about the rows it serves and the next, not about the read each time', async () => {
    const target = drafts({
      policy: can<unknown, Draft>('post:read', ({ row }) => {
        asked.push(row?.id ?? null);
        return row === null || row.rank >= 0;
      }),
    });
    const pages = await walk(target, 1);
    expect(pages.flatMap((page) => ids(page.rows))).toEqual(ids(ROWS));
    // Each page: the admission, its row, the one that says another page follows, and one look at the
    // columns the rule reads.
    expect(asked.length).toBeLessThanOrEqual(LIMIT * 4);
  });

  test('its cursor names a served row and counts served rows, never a refused one', async () => {
    const target = drafts();
    const page = await paginate(target, {}, { first: 2, ctx: ctxFor('me') });
    const cursor = decodeCursor(page.nextCursor ?? '', queryHash('drafts', {}));
    expect(cursor.id).toBe('d038');
    // The sort key, the typed id, then the rows of the declared limit the caller was served.
    expect(cursor.key).toEqual([38, 'd038', 2]);
  });

  test('nothing admitted is an empty last page: no cursor says rows were there', async () => {
    const page = await paginate(drafts(), {}, { first: 1, ctx: ctxFor('nobody') });
    expect(page).toEqual({ rows: [], nextCursor: null, hasMore: false });
  });

  test('a scoped live read is paged the same way', async () => {
    const target = drafts({ policy: scoped(ownOnly, () => []) });
    const page = await paginate(target, {}, { first: 2, ctx: ctxFor('me') });
    expect(ids(page.rows)).toEqual(['d037', 'd038']);
    const cursor = decodeCursor(page.nextCursor ?? '', queryHash('drafts', {}));
    expect(cursor.key.at(-1)).toBe(2);
  });
});

describe('the cache of a live read', () => {
  test('is the actor’s once the rule decides about rows, whatever cache.scope says', async () => {
    const target = drafts({ shared: 'global' });
    expect(ids(await runQuery(target, {}, { ctx: ctxFor('me') }))).toEqual(MINE);
    expect(ids(await runQuery(target, {}, { ctx: ctxFor('other') })).length).toBe(LIMIT - 3);
    expect(ids(await runQuery(target, {}, { ctx: ctxFor('me') }))).toEqual(MINE);
  });

  test('stays shared as declared where no function of the app is handed a row', async () => {
    const inOrg = canActor<unknown, Draft>('post:read', ({ actor }) => actor.orgId === 'org-a');
    const target = drafts({ policy: inOrg, shared: 'tenant' });
    await runQuery(target, {}, { ctx: ctxFor('me') });
    expect((await runQuery(target, {}, { ctx: ctxFor('other') })).length).toBe(LIMIT);
    expect(reads).toBe(1);
  });

  test('is the actor’s under a function that says it reads none: nobody watches it', async () => {
    const inOrg = can<unknown, Draft>('post:read', ({ actor }) => actor?.orgId === 'org-a');
    const target = drafts({ policy: inOrg, shared: 'tenant' });
    for (const id of ['me', 'other', 'me']) {
      expect((await runQuery(target, {}, { ctx: ctxFor(id) })).length).toBe(LIMIT);
    }
    expect(reads).toBe(2);
  });

  test('a reader whose rule never got to the row does not answer for one whose rule did', async () => {
    const adminOrOwner = can<unknown, Draft>(
      'post:read',
      ({ actor, row }) =>
        actor?.roles.includes('admin') === true || row === null || row.ownerId === actor?.id,
    );
    const target = drafts({ policy: adminOrOwner, shared: 'tenant' });
    expect((await runQuery(target, {}, { ctx: ctxFor('boss', ['admin']) })).length).toBe(LIMIT);
    expect(ids(await runQuery(target, {}, { ctx: ctxFor('me') }))).toEqual(MINE);
  });
});
