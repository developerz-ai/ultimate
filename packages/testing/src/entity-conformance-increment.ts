// Entity conformance · the atomic counter patch, `increment(n)`: added to the STORED value in the
// write itself, so concurrent increments all land; tenant-scoped, judged by the invariants on the
// moved row, a declared version still bumped, past int4 refused as Postgres refuses it (22003), and
// refused wherever it cannot ride (a text column, `updateMany`) — one meaning on every driver.

import { expect } from 'bun:test';
import type { Database, Driver } from '@ultimat3/entity';
import { entity, increment, integer, invariant, text, uuid } from '@ultimat3/entity';
import { remember } from './entity-conformance-entities';
import { checkOver, codeOf, idAt, inOrg } from './entity-conformance-support';
import type { EntityDriverCheck } from './entity-driver-conformance';

const counters = remember(
  entity('ec_inc_counters', {
    columns: {
      id: uuid().primaryKey(),
      orgId: uuid().tenant(),
      state: text({ max: 10 }).default('active'),
      failures: integer().default(0),
    },
    invariants: (c) => [
      invariant('ec_inc_failures_floor', c.failures.atLeast(0)),
      invariant(
        'ec_inc_failures_ceiling',
        c.satisfies((failures) => typeof failures === 'number' && failures <= 1000, ['failures']),
      ),
    ],
  }),
);

const locked = remember(
  entity('ec_inc_locked', {
    columns: {
      id: uuid().primaryKey(),
      orgId: uuid().tenant(),
      hits: integer().default(0),
      lockVersion: integer().default(0),
    },
    version: 'lockVersion',
  }),
);

const SET = { counters };
type Db = Database<typeof SET>;
const [ORG, OTHER_ORG] = [idAt('8a'), idAt('8b')];
const [C1, C2, C3] = [idAt('81'), idAt('82'), idAt('83')];
/** Under `MAX_VERSION_RETRIES` (16): a `defineDriver` store retries a lost row that many times. */
const RACERS = 8;

const seed = (db: Db) =>
  db.counters.insertAll([
    { id: C1, orgId: ORG, failures: 4 },
    { id: C2, orgId: ORG },
    { id: C3, orgId: OTHER_ORG },
  ]);

/** Every row's `[state, failures]` in id order, each org read by the bare repo. */
const state = async (raw: { readonly driver: Driver }) => {
  const read = (orgId: string) =>
    raw.driver.repo(counters).findMany({ orgId, orderBy: [{ column: 'id', direction: 'asc' }] });
  const rows = [...(await read(ORG)).rows, ...(await read(OTHER_ORG)).rows];
  return rows.sort((a, b) => a.id.localeCompare(b.id)).map((row) => [row.state, row.failures]);
};

export const INCREMENT_CHECKS: readonly EntityDriverCheck[] = [
  checkOver(
    SET,
    'updateAll adds the step to the stored value of every match, in the tenant only; 0 resets',
    async (db, raw) => {
      await seed(db);
      const written = await inOrg(ORG, async () => [
        await db.counters.where({ state: 'active' }).updateAll({ failures: increment(3) }),
        await db.counters.where({ id: C2 }).updateAll({ failures: increment(-1) }),
        await db.counters.where({ id: C1 }).updateAll({ failures: 0 }),
      ]);
      expect(written).toEqual([2, 1, 1]);
      expect(await state(raw)).toEqual([
        ['active', 0],
        ['active', 2],
        ['active', 0],
      ]);
    },
  ),
  checkOver(
    SET,
    'the count-conditioned write is a plain filter: increment, then disable at gte n',
    async (db, raw) => {
      await seed(db);
      const fail = () =>
        inOrg(ORG, async () => {
          await db.counters.where({ id: C1 }).updateAll({ failures: increment(1) });
          return db.counters
            .where({ id: C1, state: 'active' })
            .andWhere('failures', 'gte', 6)
            .updateAll({ state: 'disabled' });
        });
      expect([await fail(), await fail()]).toEqual([0, 1]);
      expect((await state(raw))[0]).toEqual(['disabled', 6]);
    },
  ),
  checkOver(
    SET,
    'update(id) and updateWhereReturning answer the row as stored, the step applied',
    async (db, { driver }) => {
      await seed(db);
      const row = await inOrg(ORG, () => db.counters.update(C1, { failures: increment(2) }));
      expect(row.failures).toBe(6);
      // Optional on `Repo`: a store with no rows to answer is refused, as without an increment.
      if (driver.repo(counters).updateWhereReturning === undefined) return;
      const rows = await inOrg(ORG, () =>
        db.counters.updateWhereReturning({ id: C1 }, { failures: increment(4) }),
      );
      expect(rows.map((each) => each.failures)).toEqual([10]);
    },
  ),
  checkOver(
    SET,
    'a step past a CHECK, an app-only rule or int4 is refused whole; nothing moves',
    async (db, raw) => {
      await seed(db);
      const bump = (by: number) =>
        codeOf(() =>
          inOrg(ORG, () =>
            db.counters.where({ state: 'active' }).updateAll({ failures: increment(by) }),
          ),
        );
      expect([await bump(-1), await bump(997)]).toEqual([
        'X_INVARIANT_VIOLATED',
        'X_INVARIANT_VIOLATED',
      ]);
      expect(await state(raw)).toEqual([
        ['active', 4],
        ['active', 0],
        ['active', 0],
      ]);
    },
  ),
  checkOver(
    SET,
    'an increment where it cannot ride is refused before any write',
    async (db, raw) => {
      await seed(db);
      const answers = await inOrg(ORG, async () => [
        await codeOf(() =>
          db.counters.where({ id: C1 }).updateAll({ state: increment(1) } as never),
        ),
        await codeOf(() =>
          db.counters.updateMany([{ id: C1, patch: { failures: increment(1) as never } }]),
        ),
        await codeOf(() =>
          db.counters.where({ id: C1 }).updateAll({ failures: { by: 1 } } as never),
        ),
      ]);
      expect(answers).toEqual([
        'X_INVARIANT_VIOLATED',
        'X_INVARIANT_VIOLATED',
        'X_INVARIANT_VIOLATED',
      ]);
      expect((await state(raw))[0]).toEqual(['active', 4]);
    },
  ),
  checkOver(
    SET,
    `${RACERS} concurrent increments of one row land as exactly ${RACERS}`,
    async (db, raw) => {
      await seed(db);
      const counts = await inOrg(ORG, () =>
        Promise.all(
          Array.from({ length: RACERS }, () =>
            db.counters.where({ id: C2 }).updateAll({ failures: increment(1) }),
          ),
        ),
      );
      expect(counts).toEqual(Array.from({ length: RACERS }, () => 1));
      expect((await state(raw))[1]).toEqual(['active', RACERS]);
    },
  ),
  checkOver(
    { locked },
    'a versioned entity: the step lands, the version still bumps, past int4 is 22003',
    async (db) => {
      const [id, full] = [idAt('84'), idAt('85')];
      await db.locked.insertAll([
        { id, orgId: ORG },
        { id: full, orgId: ORG, hits: 2_147_483_647 },
      ]);
      const read = (key: string) => inOrg(ORG, () => db.locked.where({ id: key }).one());
      await inOrg(ORG, () => db.locked.where({ id }).updateAll({ hits: increment(2) }));
      expect(await read(id)).toMatchObject({ hits: 2, lockVersion: 1 });
      const row = await inOrg(ORG, () =>
        db.locked.update(id, { hits: increment(1), lockVersion: 1 }),
      );
      expect(row).toMatchObject({ hits: 3, lockVersion: 2 });
      const overflow = await codeOf(() =>
        inOrg(ORG, () => db.locked.where({ id: full }).updateAll({ hits: increment(1) })),
      );
      expect(overflow).toBe('X_DB_STATEMENT_FAILED');
      expect(await read(full)).toMatchObject({ hits: 2_147_483_647, lockVersion: 0 });
    },
  ),
];
