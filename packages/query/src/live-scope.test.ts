// Single responsibility: a scope's conditions mean one thing. A read composes them as filters and a
// live window's gate asks them of each row (`inLiveScope`); for every operator, over a column whose
// declared kind decides the comparison, both admit the same rows.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { ctxOf, userActor } from '@ultimat3/core';
import { arrayOf, bigint, clearRegistry, entity, json, money, text, uuid } from '@ultimat3/entity';
import type { ScopeNode } from '@ultimat3/policy';
import { can, scoped } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { QueryScopeUncomposableError } from './errors';
import { query } from './query';
import { runQuery } from './read';
import { registerQuery, resetQueries } from './registry';
import { assertLiveScope, inLiveScope, readRelation } from './scope-compose';
import { from } from './source';

entity('live_scope_ledger', {
  columns: { id: uuid().primaryKey(), amount: bigint(), note: text({ max: 40 }).nullable() },
});

interface Row {
  readonly id: string;
  readonly amount: string;
  readonly note: string | null;
}
/** Text, as the driver hands a `bigint()` over: only the declared kind puts '9' before '10'. */
const ROWS: readonly Row[] = [
  { id: 'a', amount: '9', note: 'x' },
  { id: 'b', amount: '10', note: null },
  { id: 'c', amount: '100', note: 'y' },
];
const reader = userActor({ id: 'me', permissions: ['post:read'] });

beforeEach(() => resetQueries());
afterAll(() => clearRegistry());

const over = (scope: readonly ScopeNode<Row>[]) =>
  scoped(can<unknown, Row>('post:read'), () => scope);

const readIds = async (scope: readonly ScopeNode<Row>[]): Promise<readonly string[]> => {
  const target = registerQuery(
    'ledger',
    query({
      input: t.object({}),
      policy: over(scope),
      sql: () => from<Row>('live_scope_ledger', ROWS).orderBy('id').limit(10),
    }),
  );
  const rows = await runQuery(target, {}, { ctx: ctxOf({ actor: reader }) });
  return rows.map((row) => (row as Row).id);
};
const gateIds = (scope: readonly ScopeNode<Row>[]): readonly string[] =>
  ROWS.filter((row) =>
    inLiveScope(
      over(scope),
      { actor: reader, query: 'ledger' },
      row,
      readRelation('live_scope_ledger'),
    ),
  ).map((row) => row.id);

describe('a condition admits the same rows composed and asked of a row', () => {
  test.each([
    ['eq', [{ column: 'amount', op: 'eq', value: '10' }], ['b']],
    ['neq', [{ column: 'amount', op: 'neq', value: '10' }], ['a', 'c']],
    ['neq over a null', [{ column: 'note', op: 'neq', value: 'x' }], ['b', 'c']],
    ['in', [{ column: 'amount', op: 'in', value: ['9', '100'] }], ['a', 'c']],
    ['in, holding a null', [{ column: 'note', op: 'in', value: [null, 'y'] }], ['b', 'c']],
    ['gt', [{ column: 'amount', op: 'gt', value: '9' }], ['b', 'c']],
    ['gte', [{ column: 'amount', op: 'gte', value: '10' }], ['b', 'c']],
    ['lt', [{ column: 'amount', op: 'lt', value: '100' }], ['a', 'b']],
    ['lte', [{ column: 'amount', op: 'lte', value: '10' }], ['a', 'b']],
    ['gt null', [{ column: 'note', op: 'gt', value: null }], []],
    ['is-null', [{ column: 'note', op: 'is-null' }], ['b']],
    ['is-not-null', [{ column: 'note', op: 'is-not-null' }], ['a', 'c']],
    ['an undefined value', [{ column: 'amount', op: 'eq', value: undefined }], []],
    [
      'an and group',
      [
        {
          and: [
            { column: 'amount', op: 'gt', value: '9' },
            { column: 'note', op: 'is-null' },
          ],
        },
      ],
      ['b'],
    ],
    ['the empty scope', [], ['a', 'b', 'c']],
  ] as const satisfies readonly (readonly [
    string,
    readonly ScopeNode<Row>[],
    readonly string[],
  ])[])('%s', async (_label, scope, expected) => {
    expect(await readIds(scope)).toEqual([...expected]);
    expect(gateIds(scope)).toEqual([...expected]);
  });

  describe('one no comparison of a row in memory answers as the database does is refused', () => {
    entity('live_scope_goods', {
      columns: {
        id: uuid().primaryKey(),
        ownerId: text(),
        price: money().nullable(),
        tags: arrayOf(text()).nullable(),
        meta: json(t.object({ colour: t.string })),
      },
    });
    const goods = readRelation('live_scope_goods');
    const subject = { actor: reader, query: 'goods' };
    const price = { minor: 100, currency: 'EUR' };
    const row = {
      id: 'a',
      ownerId: 'me',
      price: { minor: 900, currency: 'EUR' },
      tags: ['a'],
      meta: { colour: 'red' },
    };
    const judged = (scope: readonly ScopeNode[]) => {
      const policy = scoped(can('post:read'), () => scope);
      assertLiveScope(policy, subject, goods);
      return inLiveScope(policy, subject, row, goods);
    };

    test.each([
      ['a money, ordered', { column: 'price', op: 'lte', value: price }],
      ['a money, equal', { column: 'price', op: 'neq', value: price }],
      ['a money against a number', { column: 'price', op: 'neq', value: 100 }],
      ['an array', { column: 'tags', op: 'neq', value: ['a'] }],
      ['an array in a list', { column: 'tags', op: 'in', value: [['a']] }],
      ['a json value, ordered', { column: 'meta', op: 'gt', value: { colour: 'blue' } }],
    ] as const satisfies readonly (readonly [string, ScopeNode])[])('%s', (_label, condition) => {
      expect(() => judged([condition])).toThrow(QueryScopeUncomposableError);
      const policy = scoped(can('post:read'), () => [condition]);
      // Asked of a row alone too: a scope is computed anew for each, and may have changed since.
      expect(() => inLiveScope(policy, subject, row, goods)).toThrow(
        `compares ${condition.column}`,
      );
    });

    test.each([
      ['whether a money is there', { column: 'price', op: 'is-not-null' }, true],
      ['whether an array is', { column: 'tags', op: 'eq', value: null }, false],
      ['a json value, equal', { column: 'meta', op: 'eq', value: { colour: 'red' } }, true],
      ['one of an empty list', { column: 'tags', op: 'in', value: [] }, false],
    ] as const satisfies readonly (readonly [string, ScopeNode, boolean])[])(
      '%s is answered',
      (_label, condition, admitted) => {
        expect(judged([condition])).toBe(admitted);
      },
    );

    test('and the printed edit is the code it says, with a value that is one', () => {
      const policy = scoped(can('post:read'), () => [{ column: 'price', op: 'eq', value: price }]);
      const fix = ((): string => {
        try {
          assertLiveScope(policy, subject, goods);
        } catch (error) {
          if (error instanceof QueryScopeUncomposableError) return error.fix;
        }
        return expect.unreachable('a condition on a whole money is refused');
      })();
      const build = new Function('scoped', 'rule', `return ({ ${fix}\n }).policy`);
      const pasted = build(scoped, can('post:read')) as ReturnType<typeof can>;
      expect(() => assertLiveScope(pasted, subject, goods)).not.toThrow();
      // Asked of a row, it is the owner's and nobody else's.
      const other = { ...subject, actor: { ...reader, id: 'another' } };
      expect(inLiveScope(pasted, subject, row, goods)).toBe(true);
      expect(inLiveScope(pasted, other, row, goods)).toBe(false);
    });

    test('with no relation to ask, a value that holds several is refused all the same', () => {
      const policy = scoped(can('post:read'), () => [{ column: 'price', op: 'eq', value: price }]);
      expect(() => assertLiveScope(policy, subject)).toThrow(QueryScopeUncomposableError);
    });
  });

  test('the descriptor of a live read asks by the declared kinds, as its window does', async () => {
    const good = { id: 'a', price: null, tags: null, meta: { colour: 'red' } };
    const live = async (condition: ScopeNode<typeof good>) => {
      resetQueries();
      const target = query({
        input: t.object({}),
        policy: scoped(can<unknown, typeof good>('post:read'), () => [condition]),
        live: true,
        sql: () => from('live_scope_goods', [good]).orderBy('id').limit(10),
      });
      const ctx = ctxOf({ actor: reader });
      const made = await registerQuery('goods', target).live({}, { ctx, enforce: false });
      return made.authorize({ actor: reader, input: {}, ctx, query: 'goods' });
    };
    await live({ column: 'meta', op: 'eq', value: { colour: 'red' } });
    // A plain number: only the column's kind says that nothing compares with it.
    await expect(live({ column: 'price', op: 'neq', value: 100 })).rejects.toThrow(
      'compares price',
    );
  });

  test('a policy with no scope leaves every row in', () => {
    const plain = can<unknown, Row>('post:read');
    const subject = { actor: reader, query: 'ledger' };
    const relation = readRelation('live_scope_ledger');
    expect(ROWS.every((row) => inLiveScope(plain, subject, row, relation))).toBe(true);
  });
});
