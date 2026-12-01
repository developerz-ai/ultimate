// Row security frames a bare read in a transaction's own statements (#1463). These tests drive the
// ledger with that framing and pin which statements count as framing.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Ctx, StatementAttribution, DbStatementEvent as StatementEvent } from '@ultimat3/core';
import { ctxOf, logger, runWithContext } from '@ultimat3/core';
import { N_PLUS_ONE_THRESHOLD } from '@ultimat3/entity';
import { createStatementLedger, isFraming } from './dev-n-plus-one';

const statement = (text: string, attribution: StatementAttribution): StatementEvent => ({
  text,
  values: [],
  durationMs: 1,
  rows: 1,
  attribution,
});

function request<T>(fn: (ctx: Ctx) => T): T {
  const ctx = ctxOf({});
  return runWithContext(ctx, () => fn(ctx));
}

// A promotion logs a line; capture them per test so the suite prints nothing.
let printWarning = logger.warn;
beforeEach(() => {
  printWarning = logger.warn;
  logger.warn = (): void => {};
});
afterEach(() => {
  logger.warn = printWarning;
});

// #1463: row security frames a bare read as BEGIN, set_config, the read and COMMIT, each event
// carrying the read's attribution; and since #1476 the settings may ride the BEGIN itself. Either
// way only the reads are counted.
describe('unit · a transaction’s framing is not a statement of the loop', () => {
  const FIND_MANY: StatementAttribution = { entity: 'posts', op: 'findMany' };
  const framed = (read: string): readonly string[] => [
    'BEGIN READ ONLY',
    "select set_config('x.tenant', $1, true)",
    read,
    'COMMIT',
  ];
  const batched = (read: string): readonly string[] => [
    "BEGIN; select set_config('x.tenant', $1, true)",
    read,
    'COMMIT',
  ];

  for (const [name, frame] of [
    ['each framing statement its own', framed],
    ['the settings riding the BEGIN', batched],
  ] as const) {
    test(`${name}: two attributed reads count as two`, () => {
      const ledger = createStatementLedger();
      const counted = request((ctx) => {
        for (let i = 0; i < 2; i += 1) {
          for (const text of frame('select * from "posts" where "org_id" = $1')) {
            ledger.observer.onStatement(statement(text, FIND_MANY));
          }
        }
        return ledger.repeatsFor(ctx);
      });
      expect(counted).toEqual([]);
      expect(ledger.repeats()).toEqual([]);
    });

    test(`${name}: five real reads still warn, counted as five`, () => {
      const ledger = createStatementLedger();
      request(() => {
        for (let i = 0; i < N_PLUS_ONE_THRESHOLD; i += 1) {
          for (const text of frame('select * from "posts" where "org_id" = $1')) {
            ledger.observer.onStatement(statement(text, FIND_MANY));
          }
        }
      });
      expect(ledger.repeats().map((one) => [one.fingerprint, one.count])).toEqual([
        ['posts.findMany', N_PLUS_ONE_THRESHOLD],
      ]);
    });
  }

  test('framing is the transaction’s own statements, never a read that mentions them', () => {
    for (const text of [
      'BEGIN',
      'begin read only',
      'START TRANSACTION ISOLATION LEVEL SERIALIZABLE',
      'COMMIT',
      'rollback',
      'SAVEPOINT x_1',
      'RELEASE SAVEPOINT x_1',
      "select set_config('x.tenant', $1, true)",
      "select set_config('x.tenant', $1, true), set_config('x.cross', $2, true);",
    ]) {
      expect({ text, framing: isFraming(text) }).toEqual({ text, framing: true });
    }
    for (const text of [
      'select * from "begins"',
      'select "commit" from "logs"',
      "select set_config('a', $1, true), * from posts",
      'insert into "savepoints" values ($1)',
    ]) {
      expect({ text, framing: isFraming(text) }).toEqual({ text, framing: false });
    }
  });

  test('a long run of settings is judged in linear time', () => {
    const many = `select ${Array.from({ length: 20_000 }, () => 'set_config(),').join('')}set_config(`;
    const started = performance.now();
    expect(isFraming(many)).toBe(false);
    expect(isFraming(`${many}'a', $1, true) from posts`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
