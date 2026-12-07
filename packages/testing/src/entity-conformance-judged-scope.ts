// Entity conformance · which app-only rules a FILTERED write judges: only those reading a column its
// patch sets. A stored row the rule would now refuse still takes a patch elsewhere; a patch naming
// the rule's column is refused and no row moves. `rejecting` turns the rule against every row, the
// way a tightened rule meets rows written under the old one.

import { expect } from 'bun:test';
import { entity, integer, invariant, text, timestamp, uuid } from '@ultimat3/entity';
import { remember } from './entity-conformance-entities';
import { checkOver, codeOf, idAt } from './entity-conformance-support';
import type { EntityDriverCheck } from './entity-driver-conformance';

let rejecting = false;
const ordered = (low: unknown, high: unknown): boolean =>
  !rejecting && typeof low === 'number' && typeof high === 'number' && low <= high;

export const ranged = remember(
  entity('ec_js_ranged', {
    columns: {
      id: uuid().primaryKey(),
      kind: text({ max: 20 }),
      low: integer(),
      high: integer(),
      label: text({ max: 20 }),
      deletedAt: timestamp().nullable(),
    },
    invariants: (c) => [invariant('ec_js_low_le_high', c.satisfies(ordered, ['low', 'high']))],
  }),
);

const [ONE, TWO] = [idAt('e1'), idAt('e2')];
const VIOLATED = 'X_INVARIANT_VIOLATED';

/** `work` with the rule refusing every row, restored whatever `work` does. */
const whileRejecting = async (work: () => Promise<void>): Promise<void> => {
  rejecting = true;
  try {
    await work();
  } finally {
    rejecting = false;
  }
};

export const JUDGED_SCOPE_CHECKS: readonly EntityDriverCheck[] = [
  checkOver(
    { ranged },
    'a filtered write judges only the app-only rules reading a column its patch sets',
    async (db, { driver }) => {
      await db.ranged.insertAll([
        { id: ONE, kind: 'k', low: 1, high: 5, label: 'one', deletedAt: null },
        { id: TWO, kind: 'k', low: 2, high: 5, label: 'two', deletedAt: null },
      ]);
      await whileRejecting(async () => {
        // The patch sets no column the rule reads: keyed, filtered, chained — each one writes.
        expect(await db.ranged.where({ id: ONE }).updateAll({ label: 'a' })).toBe(1);
        expect((await db.ranged.where({ id: ONE }).one())?.label).toBe('a');
        expect(await db.ranged.where({ kind: 'k' }).updateAll({ label: 'b' })).toBe(2);
        if (driver.repo(ranged).updateWhereReturning !== undefined) {
          const rows = await db.ranged.updateWhereReturning({ id: TWO }, { label: 'c' });
          expect(rows.map((row) => row.label)).toEqual(['c']);
        }
        // A patch naming the rule's column is judged: refused as one, keyed or filtered.
        expect(await codeOf(() => db.ranged.where({ id: ONE }).updateAll({ low: 0 }))).toBe(
          VIOLATED,
        );
        expect(await codeOf(() => db.ranged.where({ kind: 'k' }).updateAll({ high: 9 }))).toBe(
          VIOLATED,
        );
        // A soft delete's stamp is no column the rule reads.
        expect(await db.ranged.where({ id: TWO }).deleteAll()).toBe(1);
      });
      const answers = driver.repo(ranged).updateWhereReturning !== undefined;
      const { rows } = await driver.repo(ranged).findMany({ includeDeleted: true, limit: 10 });
      const stored = rows
        .map((row) => [row.id, row.low, row.high, row.label, row.deletedAt !== null] as const)
        .sort(([left], [right]) => left.localeCompare(right));
      expect(stored).toEqual([
        [ONE, 1, 5, 'b', false],
        [TWO, 2, 5, answers ? 'c' : 'b', true],
      ]);
    },
  ),
];
