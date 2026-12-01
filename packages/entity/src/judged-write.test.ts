// Which rules a filtered write judges: every constraint, and an app-only rule only when the patch
// sets a column it reads, compared by PHYSICAL name. Fails closed on what it cannot tell.

import { afterAll, describe, expect, test } from 'bun:test';
import { integer, money, text, uuid } from './columns';
import { entity } from './entity';
import { anyOf } from './expr-connectives';
import { invariant } from './invariants';
import { judgedRules, judgesInApp, keyedPlan } from './judged-write';
import { clearRegistry } from './registry';

const holds = (): boolean => true;

const priced = entity('judged_rules_priced', {
  columns: {
    id: uuid().primaryKey(),
    price: money(),
    label: text().column('shown_as'),
    stock: integer(),
    note: text(),
    tag: text(),
  },
  invariants: (c) => [
    invariant('stock_non_negative', c.stock.atLeast(0)),
    invariant('label_rule', c.satisfies(holds, ['label'])),
    invariant('currency_rule', c.price.currency.matches(holds)),
    // App-only through its `tag` operand, so of the money parts it reads `price_minor` alone. No
    // rule can read `price_scale`: an invariant names only `minor` or `currency`.
    invariant('minor_rule', anyOf(c.price.minor.atLeast(0), c.tag.matches(holds))),
    invariant('blind_rule', c.satisfies(holds, [])),
  ],
});

const locked = entity('judged_rules_locked', {
  columns: { id: uuid().primaryKey(), lockVersion: integer().default(0), note: text() },
  version: 'lockVersion',
  invariants: (c) => [invariant('version_rule', c.satisfies(holds, ['lockVersion']))],
});

const pair = entity('judged_rules_pair', {
  columns: { a: uuid(), b: uuid(), note: text() },
  primaryKey: ['a', 'b'],
  invariants: (c) => [invariant('note_rule', c.satisfies(holds, ['note']))],
});

afterAll(() => clearRegistry());

const names = (patch: object): string[] => judgedRules(priced, patch).map((rule) => rule.name);

describe('judgedRules', () => {
  test('a constraint is always judged; a rule naming no column is never skipped', () => {
    expect(names({ note: 'x' })).toEqual(['stock_non_negative', 'blind_rule']);
  });

  test('a renamed column matches by its physical name; a money patch sets its own parts', () => {
    expect(names({ label: 'x' })).toEqual(['stock_non_negative', 'label_rule', 'blind_rule']);
    expect(names({ price: { minor: 1, currency: 'EUR' } })).toEqual([
      'stock_non_negative',
      'currency_rule',
      'minor_rule',
      'blind_rule',
    ]);
  });

  test('an absent (undefined) value sets nothing; null sets the column', () => {
    expect(names({ label: undefined })).not.toContain('label_rule');
    expect(names({ label: null })).toContain('label_rule');
  });

  test('a key naming no column fails closed: every rule is judged', () => {
    expect(names({ nowhere: 1 })).toEqual([
      'stock_non_negative',
      'label_rule',
      'currency_rule',
      'minor_rule',
      'blind_rule',
    ]);
  });

  test('a version lock is advanced by every update, so a rule reading it is judged', () => {
    expect(judgesInApp(locked, { note: 'x' })).toBe(true);
    expect(judgesInApp(pair, { a: 'x' })).toBe(false);
    expect(judgesInApp(pair, { note: 'x' })).toBe(true);
  });
});

describe('keyedPlan', () => {
  const plan = (where: { column: string; op: 'eq' | 'in' }[]) => ({
    entity: 'judged_rules_pair',
    where: where.map((each) => ({ ...each, value: 'v' })),
    orderBy: [],
    limit: 1,
  });

  test('every key column with eq is keyed; a part of the key or an in-list is not', () => {
    expect(
      keyedPlan(
        pair,
        plan([
          { column: 'a', op: 'eq' },
          { column: 'b', op: 'eq' },
        ]),
      ),
    ).toBe(true);
    expect(keyedPlan(pair, plan([{ column: 'a', op: 'eq' }]))).toBe(false);
    expect(
      keyedPlan(
        pair,
        plan([
          { column: 'a', op: 'eq' },
          { column: 'b', op: 'in' },
        ]),
      ),
    ).toBe(false);
  });
});
