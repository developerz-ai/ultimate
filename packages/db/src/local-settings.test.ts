// How a root transaction opens with its settings: one message when the connection sends a batch in
// one round trip and every value passes the screen, else the BEGIN and one bound set_config each.
// A value outside the screen is never spliced, whatever the connection could send.

import { describe, expect, test } from 'bun:test';
import type { DbClient } from './client';
import { beginBatch, beginWith, withoutTimeouts } from './local-settings';
import { pgliteClient } from './pglite';
import { pinStatement } from './pin-statement';
import { raw, type SqlFragment } from './sql';
import { shownOf } from './statement-shown';

const TENANT = '0190c8f2-7d1e-7a3b-9c4d-5e6f7a8b9c0d';

function recorder(batches: boolean): { client: DbClient; sent: SqlFragment[] } {
  const sent: SqlFragment[] = [];
  const client: DbClient & { simpleBatches?: true } = {
    query: async () => [],
    one: async () => null,
    execute: async (fragment) => {
      sent.push(fragment);
      return 0;
    },
    ...(batches ? { simpleBatches: true as const } : {}),
  };
  return { client, sent };
}

describe('beginBatch', () => {
  test('a value outside the screen is refused before any SQL is built', () => {
    const { client } = recorder(true);
    for (const value of ["a'; drop table posts; --", 'a\\b', 'two words', 'x'.repeat(129)]) {
      expect(beginBatch(client, 'BEGIN', { 'x.tenant': value })).toBeUndefined();
    }
  });

  test("a name other than row security's own is never spliced: it may carry a token", () => {
    const { client } = recorder(true);
    expect(beginBatch(client, 'BEGIN', { statement_timeout: '5s' })).toBeUndefined();
    expect(beginBatch(client, 'BEGIN', { "x.t'": 'a' })).toBeUndefined();
    expect(beginBatch(client, 'BEGIN', { 'app.token': 'abc123' })).toBeUndefined();
    expect(beginBatch(client, 'BEGIN', { 'x.tenant': TENANT, 'app.token': 'abc' })).toBeUndefined();
  });

  test('a connection that cannot batch, or no settings, builds nothing', () => {
    expect(beginBatch(recorder(false).client, 'BEGIN', { 'x.tenant': TENANT })).toBeUndefined();
    expect(beginBatch(recorder(true).client, 'BEGIN', {})).toBeUndefined();
  });

  test('every setting rides the BEGIN, local to the transaction', () => {
    expect(
      beginBatch(recorder(true).client, 'BEGIN ISOLATION LEVEL SERIALIZABLE', {
        'x.tenant': TENANT,
        'x.cross': 'on',
      }),
    ).toBe(
      `BEGIN ISOLATION LEVEL SERIALIZABLE; select set_config('x.tenant', '${TENANT}', true), set_config('x.cross', 'on', true)`,
    );
  });
});

describe('beginWith', () => {
  test('a batching connection sends one statement', async () => {
    const { client, sent } = recorder(true);
    await beginWith(client, 'BEGIN', { 'x.tenant': TENANT });
    expect(sent.map((one) => one.text)).toEqual([
      `BEGIN; select set_config('x.tenant', '${TENANT}', true)`,
    ]);
    expect(sent[0]?.values).toEqual([]);
    // What every span, event and error excerpt reads instead: the values bound, never spliced.
    const shown = sent[0] === undefined ? undefined : shownOf(sent[0]);
    expect([shown?.text, shown?.values]).toEqual([
      'BEGIN; select set_config($1, $2, true)',
      ['x.tenant', TENANT],
    ]);
  });

  test('otherwise the BEGIN, then the setting bound', async () => {
    const { client, sent } = recorder(true);
    await beginWith(client, 'BEGIN', { 'x.tenant': 'two words' });
    expect(sent.map((one) => [one.text, one.values])).toEqual([
      ['BEGIN', []],
      ['select set_config($1, $2, true)', ['x.tenant', 'two words']],
    ]);
  });

  test('no settings: the BEGIN alone', async () => {
    const { client, sent } = recorder(true);
    await beginWith(client, 'BEGIN', undefined);
    expect(sent.map((one) => one.text)).toEqual(['BEGIN']);
  });
});

describe('withoutTimeouts', () => {
  const NAMES = ['statement_timeout', 'lock_timeout'] as const;
  const shown = async (session: DbClient): Promise<readonly unknown[]> => {
    const rows = await Promise.all(
      NAMES.map((name) =>
        session.one<{ readonly value: string }>(raw(`select current_setting('${name}') as value`)),
      ),
    );
    return rows.map((row) => row?.value);
  };

  test('what the session had is back, a value of its own `SET` and not the role’s default', async () => {
    const client = pgliteClient();
    try {
      await client.execute(raw("set statement_timeout = '77s'"));
      await client.execute(raw("set lock_timeout = '1234ms'"));
      const bounds: unknown[] = [];
      const session: DbClient = {
        query: (fragment) => client.query(fragment),
        one: (fragment) => client.one(fragment),
        execute: (fragment) => {
          const read = pinStatement(fragment.text);
          if (read?.kind === 'set') bounds.push(read.value);
          return client.execute(fragment);
        },
      };
      expect(await withoutTimeouts(session, () => shown(session))).toEqual(['0', '0']);
      expect(await shown(session)).toEqual(['77s', '1234ms']);
      // The pin's sweep reads the same two moves of its bound off the statements.
      expect(bounds).toEqual(['0', '77000']);
      const failed = await withoutTimeouts(session, async () =>
        expect.unreachable('it broke'),
      ).catch(() => 'refused');
      expect([failed, ...(await shown(session))]).toEqual(['refused', '77s', '1234ms']);
    } finally {
      await client.close();
    }
  }, 60_000);
});
