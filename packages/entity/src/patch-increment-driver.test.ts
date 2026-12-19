// The atomic counter patch on a `defineDriver` store: the shared cases memory and Postgres run, plus
// the race only a store merging in code can lose — a concurrent writer moving the counter between
// the kit's read and its write, which must cost a re-read, never the other writer's increment.

import { afterAll, describe, expect, test } from 'bun:test';
import { selectRows } from './adapter';
import { integer, text, uuid } from './columns';
import { database } from './database';
import { type DriverRepo, defineDriver } from './define-driver';
import { entityUniqueViolation } from './driver-errors';
import { type EntityCore, entity } from './entity';
import { invariant } from './invariants';
import { increment } from './patch-increment';
import {
  asOrg,
  type CountedDb,
  codeOf,
  counted,
  incrementCases,
  lockedCounted,
  ORG_A,
} from './patch-increment-fixture';
import { clearRegistry } from './registry';

afterAll(() => {
  clearRegistry();
});

type Stored = Map<string, Record<string, unknown>>;
type Hook = (rows: Stored) => void;

/**
 * A Map store whose `select` runs `afterRead` once it answered; with `checked`, it offers the
 * optional `updateChecked` compare-and-set too.
 */
const mapStore = (
  afterRead: { hook: Hook | undefined },
  checked: boolean,
  refuseWrite: (row: Readonly<Record<string, unknown>>, rows: Stored) => boolean = () => false,
) =>
  defineDriver({
    name: 'increment-map',
    capabilities: ['upsert'],
    repo: <Row>(table: EntityCore<Row>): DriverRepo<Row> => {
      const rows: Stored = new Map();
      const keyOf = (row: Readonly<Record<string, unknown>>) =>
        JSON.stringify(table.$primaryKey.map((key) => row[key]));
      const all = () => rows.values() as Iterable<Row>;
      const matched = (plan: Parameters<DriverRepo<Row>['count']>[0]['plan']) =>
        selectRows(table, all(), { plan, after: undefined, limit: rows.size }) as readonly Record<
          string,
          unknown
        >[];
      const set = (hit: readonly Record<string, unknown>[], patch: object) => {
        // The store's own refusal part way — a row it will not take — as a full disk would.
        if (hit.some((row) => refuseWrite({ ...row, ...patch }, rows))) {
          throw entityUniqueViolation(table, `${table.$table}_refused`);
        }
        for (const row of hit) rows.set(keyOf(row), { ...row, ...patch });
        return hit.length;
      };
      return {
        select: async (read) => {
          const found = selectRows(table, all(), read);
          afterRead.hook?.(rows);
          return found;
        },
        count: async ({ plan }) => matched(plan).length,
        insert: async (batch) => {
          for (const row of batch as readonly Record<string, unknown>[]) {
            rows.set(keyOf(row), { ...row });
          }
          return batch;
        },
        update: async ({ plan }, patch) => set(matched(plan), patch),
        ...(checked
          ? {
              updateChecked: async (
                { plan }: Parameters<DriverRepo<Row>['count']>[0],
                expected: readonly Row[],
                patch: Readonly<Record<string, unknown>>,
              ) => {
                const hit = matched(plan);
                if (!Bun.deepEquals(hit, expected)) return false;
                set(hit, patch);
                return true;
              },
            }
          : {}),
        upsert: async (batch) => batch,
        delete: async ({ plan }) => {
          const hit = matched(plan);
          for (const row of hit) rows.delete(keyOf(row));
          return hit.length;
        },
      };
    },
  });

describe('unit · defineDriver · increment()', () => {
  const concurrent: { hook: Hook | undefined } = { hook: undefined };
  const db: CountedDb = database(
    { hooks: counted, locked: lockedCounted },
    { driver: mapStore(concurrent, true) },
  );
  incrementCases(() => db, 2000, 8);
});

// No `updateChecked`: the per-row write conditioned on the counter as read is the only guard left.
describe.each([true, false])(
  'unit · defineDriver · increment() racing · updateChecked %p',
  (checked) => {
    const concurrent: { hook: Hook | undefined } = { hook: undefined };
    const db: CountedDb = database(
      { hooks: counted, locked: lockedCounted },
      { driver: mapStore(concurrent, checked) },
    );

    test('a concurrent writer between the read and the write costs a re-read, not its increment', async () => {
      const id = '00000000-0000-7000-8000-000000003001';
      await asOrg(ORG_A, () => db.hooks.insert({ id, orgId: ORG_A, label: 'race' }));
      // Between the kit's read and its write, another process adds 10: the write conditioned on the
      // value it read must miss, re-read and add on top — an unconditioned one would store 1.
      let fired = false;
      concurrent.hook = (rows) => {
        if (fired) return;
        fired = true;
        const key = JSON.stringify([id]);
        const row = rows.get(key);
        if (row !== undefined) rows.set(key, { ...row, failures: Number(row['failures']) + 10 });
      };
      try {
        expect(
          await asOrg(ORG_A, () => db.hooks.where({ id }).updateAll({ failures: increment(1) })),
        ).toBe(1);
      } finally {
        concurrent.hook = undefined;
      }
      expect(fired).toBe(true);
      expect((await asOrg(ORG_A, () => db.hooks.where({ id }).one()))?.failures).toBe(11);
    });
  },
);

/** A rule over two columns, only one of which the increment moves: a disabled endpoint counts nothing. */
const gated = entity('patch_increment_gated', {
  columns: {
    id: uuid().primaryKey(),
    state: text({ max: 10 }).default('active'),
    failures: integer().default(0),
  },
  invariants: (c) => [
    invariant(
      'patch_increment_gated_disabled_counts_nothing',
      c.satisfies((state, failures) => state === 'active' || failures === 0, ['state', 'failures']),
    ),
  ],
});

// With `updateChecked`, a per-row increment compares the WHOLE row as read, not the counter alone: a
// concurrent writer moving any other column is a miss, re-read and re-judged.
describe('unit · defineDriver · increment() · the whole row as read', () => {
  const concurrent: { hook: Hook | undefined } = { hook: undefined };
  const driver = mapStore(concurrent, true);
  const db = database({ gated, hooks: counted }, { driver });
  const once = (move: (row: Record<string, unknown>) => Record<string, unknown>, key: string) => {
    let fired = false;
    concurrent.hook = (rows) => {
      if (fired) return;
      const row = rows.get(key);
      if (row === undefined) return;
      fired = true;
      rows.set(key, move(row));
    };
    return () => fired;
  };

  test('a row disabled between the read and the write is re-judged, and the increment refused', async () => {
    const id = '00000000-0000-7000-8000-000000003101';
    await db.gated.insert({ id });
    const fired = once((row) => ({ ...row, state: 'disabled' }), JSON.stringify([id]));
    try {
      expect(await codeOf(db.gated.where({ id }).updateAll({ failures: increment(1) }))).toBe(
        'X_INVARIANT_VIOLATED',
      );
    } finally {
      concurrent.hook = undefined;
    }
    expect(fired()).toBe(true);
    expect(await db.gated.where({ id }).one()).toMatchObject({ state: 'disabled', failures: 0 });
  });

  test('updateWhereReturning answers the stored row, a concurrent note included', async () => {
    const id = '00000000-0000-7000-8000-000000003102';
    await asOrg(ORG_A, () => db.hooks.insert({ id, orgId: ORG_A, label: 'note-race' }));
    const fired = once((row) => ({ ...row, note: 'theirs' }), JSON.stringify([id]));
    try {
      const [row] = await asOrg(ORG_A, () =>
        db.hooks.updateWhereReturning({ id }, { failures: increment(1) }),
      );
      expect(row).toMatchObject({ failures: 1, note: 'theirs' });
    } finally {
      concurrent.hook = undefined;
    }
    expect(fired()).toBe(true);
  });
});

// Two rows, the second refused by the store after the first was written: neither stays counted, so
// re-running the call counts each once — what Postgres's one statement gives.
describe.each([true, false])(
  'unit · defineDriver · increment() part way · updateChecked %p',
  (checked) => {
    const SECOND = '00000000-0000-7000-8000-000000003202';
    const driver = mapStore({ hook: undefined }, checked, (row) => row['id'] === SECOND);
    const db = database({ hooks: counted }, { driver });

    test('a refusal on the second row writes the first one back', async () => {
      const first = '00000000-0000-7000-8000-000000003201';
      await asOrg(ORG_A, () =>
        db.hooks.insertAll([
          { id: first, orgId: ORG_A, label: 'first' },
          { id: SECOND, orgId: ORG_A, label: 'second' },
        ]),
      );
      expect(
        await codeOf(
          asOrg(ORG_A, () =>
            db.hooks.where({ orgId: ORG_A }).updateAll({ failures: increment(1) }),
          ),
        ),
      ).toBe('X_DB_UNIQUE_VIOLATION');
      const rows = await asOrg(ORG_A, () => db.hooks.where({ orgId: ORG_A }).all());
      expect(rows.map((row) => row.failures)).toEqual([0, 0]);
    });
  },
);

/** Two key columns: the write-back must address a row by both, as the forward write does. */
const tallies = entity('patch_increment_tallies', {
  columns: { day: text({ max: 10 }), slot: text({ max: 10 }), hits: integer().default(0) },
  primaryKey: ['day', 'slot'],
});

describe.each([true, false])(
  'unit · defineDriver · increment() part way · composite key · updateChecked %p',
  (checked) => {
    const driver = mapStore({ hook: undefined }, checked, (row) => row['slot'] === 'b');
    const db = database({ tallies }, { driver });

    test('a refusal on the second row writes the first one back by its full key', async () => {
      await db.tallies.insertAll([
        { day: 'mon', slot: 'a' },
        { day: 'mon', slot: 'b' },
      ]);
      expect(await codeOf(db.tallies.where({ day: 'mon' }).updateAll({ hits: increment(1) }))).toBe(
        'X_DB_UNIQUE_VIOLATION',
      );
      const rows = await db.tallies.where({ day: 'mon' }).all();
      expect(rows.map((row) => row.hits)).toEqual([0, 0]);
    });
  },
);

// Between the batch's write of the first row and the store refusing the second, another writer
// increments the first: its committed increment is kept, and the batch is refused as torn.
describe.each([true, false])(
  'unit · defineDriver · increment() part way · a newer increment · updateChecked %p',
  (checked) => {
    const FIRST = '00000000-0000-7000-8000-000000003301';
    const SECOND = '00000000-0000-7000-8000-000000003302';
    const driver = mapStore({ hook: undefined }, checked, (row, rows) => {
      if (row['id'] !== SECOND) return false;
      const key = JSON.stringify([FIRST]);
      const first = rows.get(key);
      if (first !== undefined)
        rows.set(key, { ...first, failures: Number(first['failures']) + 10 });
      return true;
    });
    const db = database({ hooks: counted }, { driver });

    test("the rollback never undoes another writer's increment", async () => {
      await asOrg(ORG_A, () =>
        db.hooks.insertAll([
          { id: FIRST, orgId: ORG_A, label: 'first' },
          { id: SECOND, orgId: ORG_A, label: 'second' },
        ]),
      );
      expect(
        await codeOf(
          asOrg(ORG_A, () =>
            db.hooks.where({ orgId: ORG_A }).updateAll({ failures: increment(1) }),
          ),
        ),
      ).toBe('X_DB_SERIALIZATION_FAILURE');
      const rows = await asOrg(ORG_A, () => db.hooks.where({ orgId: ORG_A }).all());
      expect(rows.map((row) => row.failures)).toEqual([11, 0]);
    });
  },
);
