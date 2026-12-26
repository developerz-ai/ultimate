// Single responsibility: what becomes of a read whose rule throws on a row. An error about the row
// leaves that row out, and the short answer is nobody's cached one; an error about anything else, or
// a rule that threw on more rows than it let through, fails the read.

import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { isolateTiers, lruTier, registerTier, resetTiers } from '@ultimat3/cache';
import {
  configureCursorSigning,
  ctxOf,
  memoryErrorReporter,
  resetCursorSigning,
  resetErrorReporting,
  UltimateError,
  userActor,
} from '@ultimat3/core';
import { installErrorReporter } from '@ultimat3/core/adapter';
import { can, or, type Policy, scoped } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { paginate } from './pagination';
import { resetPolicyWarnings } from './policy-warnings';
import { query } from './query';
import { runQuery } from './read';
import { registerQuery, resetQueries } from './registry';
import { from } from './source';

interface Offer {
  readonly id: string;
  readonly currency: string;
}
const eur = (id: string): Offer => ({ id, currency: 'EUR' });
const usd = (id: string): Offer => ({ id, currency: 'USD' });
const ids = (rows: readonly object[]): string[] => rows.map((row) => (row as Offer).id);

/** The rule of an app that never met a row without its author. */
const byAuthor = (row: object): boolean =>
  (row as { readonly author: { readonly id: string } }).author.id === 'me';

const coded = (code: string) =>
  new UltimateError({ code, cause: 'as the test says', fix: 'x doctor --json' });

let stored: readonly Offer[] = [];
let reads = 0;
/** What the rule does with a row in another currency. */
let refuse: (row: Offer) => boolean = () => false;
const actor = { ...userActor({ id: 'me', orgId: 'org-a' }), permissions: ['post:read'] };

interface Declared {
  readonly scoped?: boolean;
  readonly limit?: number;
  readonly rule?: Policy<unknown, Offer>;
}
const plain = can<unknown, Offer>(
  'post:read',
  ({ row }) => row === null || row.currency === 'EUR' || refuse(row),
);
const offers = ({ scoped: hasScope = false, limit = 10, rule = plain }: Declared = {}) => {
  return registerQuery(
    'offers',
    query({
      input: t.object({}),
      policy: hasScope ? scoped(rule, () => []) : rule,
      live: !hasScope,
      cache: { tags: [{ entity: 'offers' }], ttlMs: 60_000 },
      sql: () =>
        from<Offer>('offers', () => {
          reads += 1;
          return stored;
        })
          .orderBy('id')
          .limit(limit),
    }),
  );
};
/** A call of its own request, as another visitor's is. */
const ask = async (target: ReturnType<typeof offers>, ctx = ctxOf({ actor })) =>
  ids(await runQuery(target, {}, { ctx }));

const reporter = memoryErrorReporter();
let restoreTiers: (() => void) | undefined;
beforeEach(() => {
  resetQueries();
  resetPolicyWarnings();
  configureCursorSigning('test-secret');
  restoreTiers?.();
  restoreTiers = isolateTiers();
  resetTiers();
  registerTier(lruTier());
  reporter.reset();
  installErrorReporter(reporter);
  stored = [eur('a'), usd('b'), eur('c')];
  reads = 0;
  refuse = () => false;
});
afterEach(() => resetErrorReporting());
afterAll(() => {
  restoreTiers?.();
  resetCursorSigning();
});

/** A value of this row the rule could not work with. */
const ABOUT_THE_ROW: readonly (readonly [string, () => unknown])[] = [
  ['TypeError', () => new TypeError('row.author is null')],
  ['RangeError', () => new RangeError('Invalid Date')],
  ['SyntaxError', () => new SyntaxError('JSON Parse error')],
  ['X_CURRENCY_MISMATCH', () => coded('X_CURRENCY_MISMATCH')],
  ['X_INSTANT_INVALID', () => coded('X_INSTANT_INVALID')],
  ['X_VALIDATION_FAILED', () => coded('X_VALIDATION_FAILED')],
];
/** Who asks, or where: no other row would fare better. */
const ABOUT_ANYTHING_ELSE: readonly (readonly [string, () => unknown])[] = [
  ['a fact this process was not handed', () => coded('X_ADMIN_DENIED')],
  ['a closed database', () => coded('X_DB_UNAVAILABLE')],
  ['a missing context', () => coded('X_NO_CONTEXT')],
  ['a missing service', () => coded('X_SERVICE_MISSING')],
  ['an abort', () => new DOMException('The operation was aborted.', 'AbortError')],
  ['an abort of the framework’s', () => coded('X_ABORTED')],
  ['a code of the app’s own', () => coded('X_APP_LEDGER_CLOSED')],
  ['a value that is no error', () => 'no'],
];

describe.each([
  ['a live read', {}],
  ['a scoped read', { scoped: true }],
] as const)('%s', (_name, declared) => {
  test.each(ABOUT_THE_ROW)(
    '%s: the row is left out, the others are served',
    async (_code, error) => {
      refuse = () => {
        throw error();
      };
      expect(await ask(offers(declared))).toEqual(['a', 'c']);
    },
  );

  test.each(ABOUT_ANYTHING_ELSE)('%s: the read fails, with that error', async (_what, error) => {
    const thrown = error();
    refuse = () => {
      throw thrown;
    };
    const target = offers(declared);
    const outcome = await ask(target).catch((met: unknown) => ({ met }));
    expect(outcome).toEqual({ met: thrown });
    const page = paginate(target, {}, { first: 5, ctx: ctxOf({ actor }) });
    expect(await page.catch((met: unknown) => ({ met }))).toEqual({ met: thrown });
  });

  test('one clause throws over the row and another over a missing service: the read fails', async () => {
    const missing = coded('X_SERVICE_MISSING');
    const byRow = can<unknown, Offer>(
      'post:read',
      ({ row }) => row === null || row.currency === 'EUR' || byAuthor(row),
    );
    const byService = can<unknown, Offer>('post:read', ({ row }) => {
      if (row?.currency !== 'USD') return row === null;
      throw missing;
    });
    for (const rule of [or(byRow, byService), or(byService, byRow)]) {
      resetQueries();
      const target = offers({ ...declared, rule });
      expect(await ask(target).catch((met: unknown) => ({ met }))).toEqual({ met: missing });
    }
    // Two that could not say for the row alone: the row is left out.
    resetQueries();
    expect(await ask(offers({ ...declared, rule: or(byRow, byRow) }))).toEqual(['a', 'c']);
  });

  test('a rule that throws on every row fails the read: that is the rule', async () => {
    stored = [usd('a'), usd('b')];
    refuse = byAuthor;
    const target = offers(declared);
    await expect(ask(target)).rejects.toThrow(TypeError);
    await expect(paginate(target, {}, { first: 1, ctx: ctxOf({ actor }) })).rejects.toThrow(
      TypeError,
    );
    // Of no row there is nothing to say.
    stored = [];
    expect(await ask(target)).toEqual([]);
  });

  test('so does one that throws on more rows than it lets through', async () => {
    const target = offers(declared);
    // It refuses a draft before it comes to the part that fails, and fails on every other row.
    stored = [usd('draft'), usd('b'), usd('c')];
    refuse = (row) => row.id !== 'draft' && byAuthor(row);
    await expect(ask(target)).rejects.toThrow(TypeError);
    await expect(paginate(target, {}, { first: 5, ctx: ctxOf({ actor }) })).rejects.toThrow(
      TypeError,
    );
    // One row that is broken in a list it answers about, and as many as it lets through: the rows'.
    stored = [usd('draft'), usd('b'), eur('c')];
    expect(await ask(target)).toEqual(['c']);
    stored = [usd('b'), usd('c'), eur('d')];
    await expect(ask(target)).rejects.toThrow(TypeError);
    // However many it refused, it let none through.
    refuse = (row) => (row.id !== 'z' ? false : byAuthor(row));
    stored = [usd('b'), usd('c'), usd('d'), usd('z')];
    await expect(ask(target)).rejects.toThrow(TypeError);
  });

  test('an answer a row was left out of is not kept: the next read is a read', async () => {
    refuse = byAuthor;
    const target = offers(declared);
    const ctx = ctxOf({ actor });
    expect(await ask(target, ctx)).toEqual(['a', 'c']);
    expect(await ask(target, ctx)).toEqual(['a', 'c']);
    expect(reads).toBe(2);
    // The row is mended, or the rule is, and nobody busts a tag for either.
    refuse = () => true;
    expect(await ask(target)).toEqual(['a', 'b', 'c']);
    // Whole, it is kept as declared.
    expect(await ask(target)).toEqual(['a', 'b', 'c']);
    expect(reads).toBe(3);
  });

  test('those who asked together are one read, and each is served it', async () => {
    refuse = byAuthor;
    const target = offers(declared);
    const answers = await Promise.all([ask(target), ask(target), ask(target)]);
    expect(answers).toEqual([
      ['a', 'c'],
      ['a', 'c'],
      ['a', 'c'],
    ]);
    expect(reads).toBe(1);
  });
});

test('each different error is reported, by its code or class and never by its message', async () => {
  const target = offers();
  const errors: (() => unknown)[] = [
    () => new TypeError('row.author is null on b'),
    () => new TypeError('row.author is null on another'),
    () => new RangeError('Invalid Date'),
    () => coded('X_CURRENCY_MISMATCH'),
    () => coded('X_VALIDATION_FAILED'),
  ];
  for (const error of errors) {
    refuse = () => {
      throw error();
    };
    expect(await ask(target)).toEqual(['a', 'c']);
  }
  expect(reporter.events).toHaveLength(4);
});

test('a page that begins with rows the rule throws on goes on to those it lets through', async () => {
  stored = [usd('a'), usd('b'), eur('y'), eur('z')];
  refuse = byAuthor;
  const page = await paginate(offers(), {}, { first: 1, ctx: ctxOf({ actor }) });
  expect(ids(page.rows)).toEqual(['y']);
});

test('a page of a live read asks about the rest where the rows it met say it is the rule', async () => {
  const target = offers();
  refuse = byAuthor;
  // Three broken ones before the two a page of one looks at, in a read that is sound.
  stored = [...[...'abc'].map(usd), ...[...'uvwxyz'].map(eur)];
  const page = await paginate(target, {}, { first: 1, ctx: ctxOf({ actor }) });
  expect(ids(page.rows)).toEqual(['u']);
  // And in one that is not.
  stored = [...[...'abcde'].map(usd), eur('y'), eur('z')];
  await expect(paginate(target, {}, { first: 1, ctx: ctxOf({ actor }) })).rejects.toThrow(
    TypeError,
  );
});

test('a page that is full before the rows a rule fails on is served, and is never the last one', async () => {
  const target = offers();
  refuse = byAuthor;
  stored = [eur('a'), eur('b'), usd('c'), usd('d'), usd('e')];
  const ctx = ctxOf({ actor });
  await expect(ask(target)).rejects.toThrow(TypeError);
  const page = await paginate(target, {}, { first: 1, ctx });
  expect(ids(page.rows)).toEqual(['a']);
  const after = page.nextCursor;
  if (after === null) return expect.unreachable('the page read as the end of the list');
  // The one that comes to them says what the whole read says.
  await expect(paginate(target, {}, { first: 1, after, ctx })).rejects.toThrow(TypeError);
});
