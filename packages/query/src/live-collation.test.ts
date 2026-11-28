// A LIVE read ordered by a declared text column is REFUSED at subscribe time with
// `X_LIVE_ORDER_COLLATION`, in every environment. A `collate('C')` column, a non-text key and an
// undeclared relation (no kind to know) are left alone.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { ctxOf, isUltimateError, userActor } from '@ultimat3/core';
import { clearRegistry, entity, enumerated, integer, text, url, uuid } from '@ultimat3/entity';
import { allow } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { toLiveQuery } from './live';
import { assertLiveOrderCollation, QueryLiveOrderCollationError } from './live-collation';
import { query } from './query';
import { registerQuery, resetQueries } from './registry';
import type { QueryShape } from './shape';
import { from } from './source';

const TABLE = 'query_live_collation';

interface Member {
  readonly id: string;
  readonly name: string;
  readonly handle: string;
  readonly rank: number;
}

const shapeOrderedBy = (relation: string, column: string): QueryShape => ({
  entity: relation,
  filters: [],
  orderBy: [{ column, direction: 'asc' }],
  limit: 20,
  unsupported: [],
});

beforeAll(() => {
  entity(TABLE, {
    columns: {
      id: uuid().primaryKey(),
      name: text({ max: 40 }),
      handle: text({ max: 40 }).collate('C'),
      rank: integer(),
      status: enumerated(['active', 'away']),
      site: url(),
    },
  });
});

afterAll(() => {
  clearRegistry();
});

const refusal = (column: string, relation = TABLE): QueryLiveOrderCollationError => {
  try {
    assertLiveOrderCollation('members', shapeOrderedBy(relation, column));
  } catch (error) {
    if (error instanceof QueryLiveOrderCollationError) return error;
    throw error;
  }
  return expect.unreachable(`${relation}.${column} was not refused`);
};

describe('assertLiveOrderCollation', () => {
  test('a declared text order key is refused, naming the code, the column and both ways out', () => {
    const error = refusal('name');
    expect(isUltimateError(error) && error.code).toBe('X_LIVE_ORDER_COLLATION');
    expect(error.cause).toContain('members');
    expect(error.cause).toContain(`${TABLE}.name`);
    expect(error.fix).toContain(".collate('C')");
    expect(error.fix).toContain('x db gen');
    expect(error.fix).toContain(".orderBy('createdAt', 'desc').orderBy('id')");
  });

  // `enumerated()`, `url()`, `tz()` and `locale()` are text in Postgres but have no `.collate()`:
  // the only way out the fix may print for them is a different order key.
  test.each([
    ['enumerated()', 'status'],
    ['url()', 'site'],
  ] as const)(
    'a %s order key is refused, and its fix offers only a non-text key',
    (_kind, column) => {
      const { fix } = refusal(column);
      expect(fix).not.toContain('collate');
      expect(fix).not.toContain('x db gen');
      expect(fix).toContain(".orderBy('createdAt', 'desc').orderBy('id')");
    },
  );

  test.each([
    ['a collate("C") text key', TABLE, 'handle'],
    ['a non-text key', TABLE, 'rank'],
    ['a relation no entity declares', 'unknown_report', 'name'],
    ['a prototype key', TABLE, 'constructor'],
  ] as const)('allowed: %s', (_why, relation, column) => {
    expect(() =>
      assertLiveOrderCollation('members', shapeOrderedBy(relation, column)),
    ).not.toThrow();
  });
});

describe('toLiveQuery refuses at subscribe time', () => {
  beforeEach(() => {
    resetQueries();
  });

  const byName = () =>
    registerQuery(
      'liveMembersByName',
      query({
        input: t.object({}),
        policy: allow(),
        live: true,
        sql: () => from<Member>(TABLE, []).orderBy('name').limit(20),
      }),
    );

  test('a live read ordered by name does not subscribe, on every subscribe', async () => {
    const ctx = ctxOf({ actor: userActor({ id: 'u1' }) });
    const target = byName();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const error = await toLiveQuery(target, {}, { ctx, epoch: 'build-1' }).then(
        () => expect.unreachable('subscribed'),
        (caught: unknown) => caught,
      );
      expect(isUltimateError(error) && error.code).toBe('X_LIVE_ORDER_COLLATION');
    }
  });
});
