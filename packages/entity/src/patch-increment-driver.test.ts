// The atomic counter patch on a `defineDriver` store: the shared cases memory and Postgres run, plus
// the race only a store merging in code can lose — a concurrent writer moving the counter between
// the kit's read and its write, which must cost a re-read, never the other writer's increment.

import { afterAll, describe, expect, test } from 'bun:test';
import { selectRows } from './adapter';
import { database } from './database';
import { type DriverRepo, defineDriver } from './define-driver';
import type { EntityCore } from './entity';
import { increment } from './patch-increment';
import {
  asOrg,
  type CountedDb,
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
const mapStore = (afterRead: { hook: Hook | undefined }, checked: boolean) =>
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
