// The one authz escape on the read path, and the bar it is held to. It was `enforce: false` — a
// bare boolean with no capability, no reason and no audit — while the framework's OTHER authz
// escape (`@ultimat3/entity`'s `crossTenant`) refuses a boolean argument outright, because it
// "reads exactly like forgetting the tenant". The same is true of a forgotten policy.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { isolateTiers, lruTier, registerTier, resetTiers, tag } from '@ultimat3/cache';
import { ctxOf, userActor } from '@ultimat3/core';
import { can } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { query, type SourceOptions } from './query';
import { runQuery, sourceFor } from './read';
import { resetQueries } from './registry';
import { from } from './source';

interface Row {
  readonly id: string;
}

const denied = () =>
  query({
    input: t.object({ noop: t.boolean }),
    policy: can('post:read'),
    sql: () => from<Row>('posts', () => [{ id: '1' }]).orderBy('id', 'asc'),
  }).named('guardedRead');

/** No permission at all: every enforced build has to refuse this caller. */
const stranger = ctxOf({ actor: userActor({ id: 'u9' }) });

afterEach(() => {
  resetQueries();
});

describe('skipping a read policy costs a written reason', () => {
  test('the default build enforces — nothing is skipped by omission', async () => {
    await expect(sourceFor(denied(), { noop: true }, { ctx: stranger })).rejects.toThrow(
      /X_FORBIDDEN|X_UNAUTHENTICATED/,
    );
  });

  test('a stated reason is what opens it, and the source is built', async () => {
    const source = await sourceFor(
      denied(),
      { noop: true },
      { ctx: stranger, unenforced: 'a test asserting the SQL text reads no rows' },
    );
    expect(source.toSQL().sql).toContain('posts');
  });

  test('a BLANK reason is refused — an escape with no argument is a pragma', async () => {
    await expect(
      sourceFor(denied(), { noop: true }, { ctx: stranger, unenforced: '   ' }),
    ).rejects.toThrow(/blank unenforced reason/);
  });

  test('the refusal happens before the source exists, so nothing is read on a blank one', async () => {
    let built = 0;
    const counted = query({
      input: t.object({ noop: t.boolean }),
      policy: can('post:read'),
      sql: () => {
        built += 1;
        return from<Row>('posts', () => [{ id: '1' }]).orderBy('id', 'asc');
      },
    }).named('countedRead');

    await expect(
      sourceFor(counted, { noop: true }, { ctx: stranger, unenforced: '' }),
    ).rejects.toThrow(/blank unenforced reason/);
    expect(built).toBe(0);
  });
});

describe('rows read without the policy are nobody else’s answer', () => {
  const mine = (cached: boolean) =>
    query({
      input: t.object({}),
      policy: can<unknown, Row>(
        'post:read',
        ({ actor, row }) => row === null || row.id === actor?.id,
      ),
      live: true,
      ...(cached ? { cache: { tags: [tag('posts')] } } : {}),
      sql: () =>
        from<Row>('posts', () => [{ id: 'u1' }, { id: 'u2' }])
          .orderBy('id', 'asc')
          .limit(5),
    }).named('mine');
  const reader = () => ctxOf({ actor: userActor({ id: 'u1', permissions: ['post:read'] }) });
  const unenforced = 'a test asserting what the reads after it are served';

  let restoreTiers = (): void => undefined;
  beforeEach(() => {
    restoreTiers = isolateTiers();
    resetTiers();
    registerTier(lruTier());
  });
  afterEach(() => restoreTiers());

  test.each([
    ['the request’s memo', false, false],
    ['the request’s memo, by a fresh read', false, true],
    ['a cache tier', true, false],
  ])('they are not kept in %s, nor taken from it', async (_where, cached, fresh) => {
    const [target, ctx] = [mine(cached), reader()];
    const ids = async (options: SourceOptions) =>
      (await runQuery(target, {}, options)).map((row) => Reflect.get(row, 'id'));
    expect(await ids({ ctx, unenforced, fresh })).toEqual(['u1', 'u2']);
    // Another request of the same person's has a memo of its own, and the tiers in common.
    expect(await ids({ ctx: reader() })).toEqual(['u1']);
    expect(await ids({ ctx })).toEqual(['u1']);
    expect(await ids({ ctx, unenforced })).toEqual(['u1', 'u2']);
  });
});
