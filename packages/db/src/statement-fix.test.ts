// Which fix a refusal without a code of its own carries: a failover, a server going away and a wrong
// statement are three things to do, and one line told all three to correct the SQL.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { statementFailedFix } from './statement-fix';

const before = process.env['DATABASE_URL'];
beforeEach(() => {
  process.env['DATABASE_URL'] = 'postgres://app@db.internal:5432/app';
});
afterEach(() => {
  if (before === undefined) delete process.env['DATABASE_URL'];
  else process.env['DATABASE_URL'] = before;
});

const commandOf = (state: string, said?: string): string =>
  statementFailedFix(state, said).split('   #')[0] ?? '';

describe('the fix of X_DB_STATEMENT_FAILED', () => {
  test('25006 asks the server whether it is a standby', () => {
    expect(commandOf('25006')).toBe('psql "$DATABASE_URL" -c "select pg_is_in_recovery()"');
  });

  test.each(['57P01', '57P02', '57P03', '08006', '08007', '08P01'])(
    '%s is the server going away, never the statement',
    (state) => {
      expect(commandOf(state)).toBe('psql "$DATABASE_URL" -c "select pg_postmaster_start_time()"');
      expect(statementFailedFix(state)).toContain('the statement is not at fault');
    },
  );

  // The connection may go once the server has committed and before its answer is here. Told to run the
  // transaction again, somebody was charged twice.
  test.each(['57P01', '08006', '08007', '08P01'])('%s at a COMMIT: a look comes first', (state) => {
    expect(statementFailedFix(state)).toContain(
      'a COMMIT and a write of its own only after a look at whether they landed',
    );
  });

  test.each(['42601', '22P02', '57P04', '57P05'])(
    '%s stays the statement to run by hand',
    (state) => {
      expect(commandOf(state)).toBe('psql "$DATABASE_URL" -c "<the statement in cause>"');
    },
  );

  test('a row no partition holds: the job that makes them, never the row', () => {
    const fix = statementFailedFix('23514', 'no partition of relation "events" found for row');
    expect(fix).toStartWith('await maintainPartitions.enqueue({})   # ');
  });

  test.each([
    'no partition of relation "e" found for row',
    'updated partition constraint for default partition "e" would be violated by some row',
    'cannot detach partitions concurrently when a default partition exists',
    'when a default partition exists',
  ])('a CHECK named after the sentence (%s) is still the statement’s own fault', (name) => {
    const said = `new row for relation "events" violates check constraint "${name}"`;
    expect(commandOf('23514', said)).toBe('psql "$DATABASE_URL" -c "<the statement in cause>"');
    // Nor is the sentence itself anything under a state it does not come with.
    expect(commandOf('42601', name)).toBe('psql "$DATABASE_URL" -c "<the statement in cause>"');
  });

  test.each([
    [
      '23514',
      'updated partition constraint for default partition "e_rest" would be violated by some row',
    ],
    ['55000', 'cannot detach partitions concurrently when a default partition exists'],
  ])(
    'a default partition in the way (%s) is detached, whatever the statement was',
    (state, said) => {
      expect(statementFailedFix(state, said)).toStartWith(
        'psql "$DATABASE_URL" -c "alter table <the table> detach partition <its default partition>"',
      );
    },
  );

  test('the embedded database has no URL, so its fix names no psql', () => {
    delete process.env['DATABASE_URL'];
    const mode = process.env['ULTIMATE_ENV'];
    process.env['ULTIMATE_ENV'] = 'development';
    try {
      expect(statementFailedFix('25006')).toStartWith('x errors explain X_DB_STATEMENT_FAILED');
    } finally {
      if (mode === undefined) delete process.env['ULTIMATE_ENV'];
      else process.env['ULTIMATE_ENV'] = mode;
    }
  });
});
