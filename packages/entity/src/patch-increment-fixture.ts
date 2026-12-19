// Single responsibility: the atomic counter patch's behaviour on a driver, written once and run by the
// memory unit file, the real-server live file and the `defineDriver` file, so the three cannot prove
// different rules. A test double, not public API: not exported from `index.ts`, and excluded from
// the package.

import { expect, test } from 'bun:test';
import { ctxOf, isUltimateError, runWithContext, userActor } from '@ultimat3/core';
import { integer, text, uuid } from './columns';
import type { Database } from './database';
import { entity } from './entity';
import { invariant } from './invariants';
import { increment } from './patch-increment';

export const ORG_A = '00000000-0000-4000-8000-0000000000a1';
export const ORG_B = '00000000-0000-4000-8000-0000000000b2';

/**
 * A webhook endpoint's failure counter, the reference case (#1772): tenant-scoped, a CHECK the
 * database enforces (`failures >= 0`) and a rule only the app can judge (`failures <= 1000`).
 */
export const counted = entity('patch_increment_hooks', {
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid().tenant(),
    label: text({ max: 40 }),
    state: text({ max: 10 }).default('active'),
    failures: integer().default(0),
    note: text({ max: 40 }).nullable(),
    spare: integer().nullable(),
  },
  invariants: (c) => [
    invariant('patch_increment_failures_floor', c.failures.atLeast(0)),
    invariant(
      'patch_increment_failures_ceiling',
      c.satisfies((failures) => typeof failures === 'number' && failures <= 1000, ['failures']),
    ),
  ],
});

/** The same counter under a declared optimistic lock: an increment still bumps the version. */
export const lockedCounted = entity('patch_increment_locked', {
  columns: {
    id: uuid().primaryKey(),
    hits: integer().default(0),
    lockVersion: integer().default(0),
  },
  version: 'lockVersion',
});

export type CountedDb = Database<{
  readonly hooks: typeof counted;
  readonly locked: typeof lockedCounted;
}>;

const idAt = (n: number): string => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;

/** A request whose actor carries `orgId`: where the tenant guard takes the tenant from. */
export const asOrg = <T>(orgId: string, work: () => Promise<T>): Promise<T> =>
  runWithContext(ctxOf({ actor: userActor({ id: 'increment-actor', orgId }) }), work);

export const codeOf = async (pending: Promise<unknown>): Promise<string> => {
  const error = await pending.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (error === undefined) return 'resolved';
  return isUltimateError(error) ? error.code : 'not an UltimateError';
};

/**
 * Every case, registered on the calling file's `describe`. `base` keeps ids apart per driver.
 * `writers` is the concurrent case's width: a `defineDriver` store merging in code retries a lost
 * row a bounded number of times (`MAX_VERSION_RETRIES`), so it is run narrower than that bound.
 */
export const incrementCases = (db: () => CountedDb, base: number, writers = 24): void => {
  const seed = (n: number, orgId = ORG_A, failures = 0): Promise<string> =>
    asOrg(orgId, async () => {
      const id = idAt(base + n);
      await db().hooks.insert({ id, orgId, label: `hook-${base + n}`, failures });
      return id;
    });
  const stored = (id: string, orgId = ORG_A) => asOrg(orgId, () => db().hooks.where({ id }).one());

  test('updateAll adds the step to every matched row, answers the count; 0 resets', async () => {
    const a = await seed(1, ORG_A, 4);
    const b = await seed(2, ORG_A, 0);
    const label = `hook-${base + 1}`;
    expect(
      await asOrg(ORG_A, () =>
        db()
          .hooks.where({ label })
          .updateAll({ failures: increment(3) }),
      ),
    ).toBe(1);
    expect((await stored(a))?.failures).toBe(7);
    const both = await asOrg(ORG_A, () =>
      db()
        .hooks.where({ orgId: ORG_A })
        .andWhere('id', 'in', [a, b])
        .updateAll({ failures: increment(1), note: 'seen' }),
    );
    expect(both).toBe(2);
    expect(await stored(a)).toMatchObject({ failures: 8, note: 'seen' });
    expect(await stored(b)).toMatchObject({ failures: 1, note: 'seen' });
    expect(await asOrg(ORG_A, () => db().hooks.where({ id: a }).updateAll({ failures: 0 }))).toBe(
      1,
    );
    expect((await stored(a))?.failures).toBe(0);
    // A negative step counts down.
    await asOrg(ORG_A, () =>
      db()
        .hooks.where({ id: b })
        .updateAll({ failures: increment(-1) }),
    );
    expect((await stored(b))?.failures).toBe(0);
  });

  test('the count-conditioned rule is one statement: increment, then disable at >= 3', async () => {
    const id = await seed(3, ORG_A, 1);
    const fail = () =>
      asOrg(ORG_A, async () => {
        await db()
          .hooks.where({ id })
          .updateAll({ failures: increment(1) });
        return db()
          .hooks.where({ id, state: 'active' })
          .andWhere('failures', 'gte', 3)
          .updateAll({ state: 'disabled' });
      });
    expect(await fail()).toBe(0);
    expect(await fail()).toBe(1);
    expect(await stored(id)).toMatchObject({ failures: 3, state: 'disabled' });
  });

  test('updateWhereReturning and update(id) answer the rows as stored, increment applied', async () => {
    const id = await seed(4, ORG_A, 10);
    const rows = await asOrg(ORG_A, () =>
      db().hooks.updateWhereReturning({ id }, { failures: increment(5) }),
    );
    expect(rows.map((row) => row.failures)).toEqual([15]);
    const row = await asOrg(ORG_A, () => db().hooks.update(id, { failures: increment(-15) }));
    expect(row.failures).toBe(0);
    expect((await stored(id))?.failures).toBe(0);
  });

  test("another tenant's rows are not reached, and their counter does not move", async () => {
    const mine = await seed(5, ORG_A, 0);
    const theirs = await seed(6, ORG_B, 0);
    const written = await asOrg(ORG_A, () =>
      db()
        .hooks.where({ state: 'active' })
        .andWhere('id', 'in', [mine, theirs])
        .updateAll({ failures: increment(1) }),
    );
    expect(written).toBe(1);
    expect((await stored(mine))?.failures).toBe(1);
    expect((await stored(theirs, ORG_B))?.failures).toBe(0);
    expect(
      await codeOf(asOrg(ORG_A, () => db().hooks.update(theirs, { failures: increment(1) }))),
    ).toBe('X_NOT_FOUND');
    expect((await stored(theirs, ORG_B))?.failures).toBe(0);
  });

  test('a step past a rule is refused whole: the CHECK, the app-only rule, int4', async () => {
    const id = await seed(7, ORG_A, 0);
    const bump = (by: number) =>
      asOrg(ORG_A, () =>
        db()
          .hooks.where({ id })
          .updateAll({ failures: increment(by) }),
      );
    expect(await codeOf(bump(-1))).toBe('X_INVARIANT_VIOLATED');
    expect(await codeOf(bump(1001))).toBe('X_INVARIANT_VIOLATED');
    expect((await stored(id))?.failures).toBe(0);
  });

  test('a misplaced increment is refused before any write', async () => {
    const id = await seed(8, ORG_A, 2);
    const patch = (value: Record<string, unknown>) =>
      asOrg(ORG_A, () =>
        db()
          .hooks.where({ id })
          .updateAll(value as never),
      );
    // A text column, a nullable counter, the key, the tenant: none is a NOT NULL integer() counter.
    expect(await codeOf(patch({ label: increment(1) }))).toBe('X_INVARIANT_VIOLATED');
    expect(await codeOf(patch({ spare: increment(1) }))).toBe('X_INVARIANT_VIOLATED');
    expect(await codeOf(patch({ id: increment(1) }))).toBe('X_INVARIANT_VIOLATED');
    expect(await codeOf(patch({ orgId: increment(1) }))).toBe('X_INVARIANT_VIOLATED');
    // A look-alike from a request body is a value, and an integer() column refuses an object.
    expect(await codeOf(patch({ failures: { by: 1 } }))).toBe('X_INVARIANT_VIOLATED');
    // updateMany writes plain values only.
    const many = asOrg(ORG_A, () =>
      db().hooks.updateMany([{ id, patch: { failures: increment(1) as never } }]),
    );
    expect(await codeOf(many)).toBe('X_INVARIANT_VIOLATED');
    expect((await stored(id))?.failures).toBe(2);
  });

  test('a versioned entity: the increment lands and the version still bumps', async () => {
    const id = idAt(base + 9);
    await db().locked.insert({ id });
    expect(
      await db()
        .locked.where({ id })
        .updateAll({ hits: increment(2) }),
    ).toBe(1);
    expect(await db().locked.where({ id }).one()).toMatchObject({ hits: 2, lockVersion: 1 });
    const row = await db().locked.update(id, { hits: increment(1), lockVersion: 1 });
    expect(row).toMatchObject({ hits: 3, lockVersion: 2 });
    expect(await codeOf(db().locked.update(id, { hits: increment(1), lockVersion: 1 }))).toBe(
      'X_ENTITY_STALE',
    );
    expect(await db().locked.where({ id }).one()).toMatchObject({ hits: 3, lockVersion: 2 });
  });

  test('a step past int4 is the 22003 Postgres answers, and writes nothing', async () => {
    const id = idAt(base + 11);
    await db().locked.insert({ id, hits: 2_147_483_647 });
    expect(
      await codeOf(
        db()
          .locked.where({ id })
          .updateAll({ hits: increment(1) }),
      ),
    ).toBe('X_DB_STATEMENT_FAILED');
    expect(await db().locked.where({ id }).one()).toMatchObject({ hits: 2_147_483_647 });
  });

  test('N concurrent increments land as exactly N', async () => {
    const id = await seed(10, ORG_A, 0);
    const counts = await Promise.all(
      Array.from({ length: writers }, () =>
        asOrg(ORG_A, () =>
          db()
            .hooks.where({ id })
            .updateAll({ failures: increment(1) }),
        ),
      ),
    );
    expect(counts).toEqual(Array.from({ length: writers }, () => 1));
    expect((await stored(id))?.failures).toBe(writers);
  });
};
