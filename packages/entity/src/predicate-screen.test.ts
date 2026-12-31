// A predicate that names a part no column has is refused when the plan is built, on both drivers and
// before a row is read. A `json()` value that is an amount has the row type of a `money()` column, so
// the compiler lets its parts through: memory then answered rows where Postgres refused.

import { afterAll, describe, expect, test } from 'bun:test';
import { t } from '@ultimat3/schema';
import { money, uuid } from './columns';
import { json } from './columns-data';
import { database, memoryDriver } from './database';
import { entity } from './entity';
import type { EntityError } from './errors';
import { memoryRepo } from './memory-repo';
import { postgresRepo } from './pg-driver';
import { clearRegistry } from './registry';
import type { Predicate } from './tenancy';

const quotes = entity('predicate_screen_quotes', {
  columns: { id: uuid().primaryKey(), price: money(), offer: json(t.money) },
});

afterAll(() => {
  clearRegistry();
});

const EUR = { minor: 5, currency: 'EUR' } as const;

describe('a part of a column', () => {
  test.each([
    ['offer.currency', 'eq', 'EUR'],
    ['offer.minor', 'is-null', null],
    ['price.scale', 'eq', 2],
    ['price.toString', 'neq', 1],
  ] as const)(
    '%s %s is refused by both drivers: only a money() amount has parts',
    async (column, op, value) => {
      const memory = memoryRepo(quotes);
      await memory.insert(quotes.$parse({ price: EUR, offer: EUR }));
      const where: readonly Predicate[] = [{ column, op, value }];
      const group: readonly Predicate[] = [{ column: '$or', op: 'or', value: where }];
      // No client is installed: a refusal that reached the driver would be another code.
      for (const repo of [memory, postgresRepo(quotes)]) {
        for (const asked of [where, group]) {
          const refusal = (await repo
            .findMany({ where: asked })
            .catch((error: unknown) => error)) as EntityError;
          expect(refusal.code).toBe('X_INVARIANT_VIOLATED');
          expect(refusal.cause).toContain(`has no part "${column.split('.')[1]}"`);
        }
      }
    },
  );

  test('the parts of an amount still answer', async () => {
    const db = database({ quotes }, { driver: memoryDriver() });
    await db.quotes.insert({ price: EUR, offer: EUR });
    expect(await db.quotes.andWhere('price.currency', 'eq', 'EUR').count()).toBe(1);
    expect(await db.quotes.andWhere('price.minor', 'gt', 5).count()).toBe(0);
  });
});

// A block list read for a person who came back undefined blocks nobody. `andWhereNode` refuses it where
// the tree is written; a `where` handed over planned was counted, every row of it.
describe('an undefined value under a planned none', () => {
  const none = (value: unknown): readonly Predicate[] => [
    {
      column: 'id',
      op: 'none',
      value: {
        entity: 'predicate_screen_quotes',
        target: 'id',
        where: [{ column: '$or', op: 'or', value: [{ column: 'id', op: 'eq', value }] }],
      },
    },
  ];

  test('is refused by both drivers, for a count as for a read', async () => {
    const memory = memoryRepo(quotes);
    const row = await memory.insert(quotes.$parse({ price: EUR, offer: EUR }));
    // No client is installed: a refusal that reached the driver would be another code.
    for (const repo of [memory, postgresRepo(quotes)]) {
      for (const ask of [
        () => repo.count({ where: none(undefined) }),
        () => repo.findMany({ where: none(undefined) }),
      ]) {
        const refusal = (await ask().catch((error: unknown) => error)) as EntityError;
        expect(refusal.code).toBe('X_ENTITY_PREDICATE_NODE_INVALID');
        expect(refusal.cause).toContain('so every row would be answered');
      }
    }
    expect(await memory.count({ where: none(row.id) })).toBe(0);
  });
});
