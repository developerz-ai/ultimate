// A live window that compares a text column with `gt`/`gte`/`lt`/`lte` says so once, with the edit:
// Postgres answers by the column's collation, the live matcher by code point. Said, never refused.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { ctxOf, resetInstrumentation, subscribe, userActor } from '@ultimat3/core';
import { clearRegistry, entity, enumerated, integer, text, uuid } from '@ultimat3/entity';
import { allow, can, type ScopeNode, scoped } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { toLiveQuery } from './live';
import { LIVE_RANGE_COLLATION, resetLiveRangeWarnings, warnLiveTextRange } from './live-range';
import { query } from './query';
import { registerQuery, resetQueries } from './registry';
import { assertLiveScope, readRelation } from './scope-compose';
import type { FilterOp } from './shape';
import { from } from './source';

const TABLE = 'query_live_range';
/** Its `name` is ordered alike by both readers. */
const PLAIN = 'query_live_range_plain';

interface Member {
  readonly id: string;
  readonly name: string;
  readonly handle: string;
  readonly rank: number;
  readonly status: string;
}

beforeAll(() => {
  entity(PLAIN, {
    columns: { id: uuid().primaryKey(), name: text({ max: 40 }).collate('C') },
  });
  entity(TABLE, {
    columns: {
      id: uuid().primaryKey(),
      name: text({ max: 40 }),
      handle: text({ max: 40 }).collate('C'),
      rank: integer(),
      status: enumerated(['active', 'away']),
    },
  });
});
afterAll(() => {
  clearRegistry();
});

let warned: Readonly<Record<string, unknown>>[] = [];
beforeEach(() => {
  resetQueries();
  resetLiveRangeWarnings();
  warned = [];
  subscribe('log.record', ({ payload }) => {
    if (payload.message === LIVE_RANGE_COLLATION) {
      warned.push({ level: payload.level, ...payload.fields });
    }
  });
});
afterEach(() => resetInstrumentation());

const reader = userActor({ id: 'me', permissions: ['member:read'] });

const subscribed = (column: keyof Member & string, op: FilterOp, value: unknown) =>
  toLiveQuery(
    registerQuery(
      'members',
      query({
        input: t.object({}),
        policy: allow(),
        live: true,
        sql: () => from<Member>(TABLE, []).compare(column, op, value).orderBy('rank').limit(20),
      }),
    ),
    {},
    { ctx: ctxOf({ actor: reader }), epoch: 'build-1' },
  );

const scopedTo = (node: ScopeNode) =>
  assertLiveScope(
    scoped(can('member:read'), () => [node as ScopeNode<unknown>]),
    { actor: reader, query: 'members' },
    readRelation(TABLE),
  );

describe('a live text range', () => {
  test.each(['>', '>=', '<', '<='] as const)('a filter with %s is said, once', async (op) => {
    await subscribed('name', op, 'B');
    resetQueries();
    await subscribed('name', op, 'C');
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatchObject({ level: 'warn', query: 'members', column: 'name' });
    expect(warned[0]?.['cause']).toContain(`${TABLE}.name`);
    expect(warned[0]?.['fix']).toContain("text({ max: 40 }).collate('C')");
    expect(warned[0]?.['fix']).toContain('x db gen');
  });

  test("a subscriber's scope is said too: the shared window never carries it", () => {
    scopedTo({ column: 'name', op: 'gte', value: 'B' });
    scopedTo({ column: 'name', op: 'gte', value: 'C' });
    expect(warned).toHaveLength(1);
  });

  test('a column of the same name on another relation is judged by itself', () => {
    const column = 'name';
    warnLiveTextRange('members', PLAIN, [{ column, op: '>', value: 'B' }]);
    expect(warned).toEqual([]);
    warnLiveTextRange('members', TABLE, [{ column, op: '>', value: 'B' }]);
    expect(warned).toMatchObject([{ entity: TABLE, column }]);
  });

  test('a column with no collate() is told to name the values, never a call it lacks', () => {
    scopedTo({ column: 'status', op: 'lt', value: 'away' });
    expect(warned).toHaveLength(1);
    expect(warned[0]?.['fix']).toContain('in');
    expect(warned[0]?.['fix']).not.toContain('collate');
  });

  test.each([
    ['a collate("C") column', { column: 'handle', op: 'gt', value: 'B' }],
    ['a number', { column: 'rank', op: 'gt', value: 1 }],
    ['equality', { column: 'name', op: 'eq', value: 'B' }],
    ['a list', { column: 'name', op: 'in', value: ['B'] }],
    ['no value, which no row meets in either', { column: 'name', op: 'gt', value: null }],
    ['a column nothing declares', { column: 'constructor', op: 'gt', value: 'B' }],
  ] as const)('nothing to say: %s', (_why, node) => {
    scopedTo(node);
    expect(warned).toEqual([]);
  });
});
