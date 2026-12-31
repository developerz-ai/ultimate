// When a framed read goes in one flush and when it goes in the usual three messages, on a driver
// that answers what a server can't be made to answer on demand. What Postgres itself does with the
// flush is `prepared-reads.live.test.ts`.

import { describe, expect, test } from 'bun:test';
import { ctxOf, runWithContext, UltimateError } from '@ultimat3/core';
import type { BunSqlDriver } from './bun-sql';
import { trackPool } from './pool-gauge';
import { poolProfileFor } from './pool-profile';
import {
  PREPARED_TEXTS_MAX,
  type PreparedReads,
  preparedReads,
  preparedShare,
  WARM_READS_PER_CONNECTION,
} from './prepared-reads';
import { raw, type SqlFragment, sql } from './sql';

const SETTINGS = { 'x.tenant': 'acme' };
const ROWS = [{ id: 1 }];
const IN_THREE = [{ id: 'in three' }];
const serverError = (errno: string, routine: string) =>
  Object.assign(new Error('refused'), { errno, routine, severity: 'ERROR' });

type Answer = (text: string) => unknown;

/** A pool that prepares: what was sent on it, in order, and what `answer` says to each. */
function fakePool(answer: Answer = () => undefined) {
  const seen = { sent: [] as string[], values: [] as unknown[], released: 0, closed: 0, opened: 0 };
  const send = async (text: string, values: readonly unknown[] = []): Promise<unknown> => {
    seen.sent.push(text);
    seen.values.push(...values);
    const answered = answer(text);
    if (answered instanceof Error) throw answered;
    if (answered !== undefined) return answered;
    return Object.assign(text === 'COMMIT' || text.startsWith('BEGIN') ? [] : [...ROWS], {
      command: text.split(' ')[0],
    });
  };
  const open = (): BunSqlDriver => {
    seen.opened += 1;
    return {
      unsafe: send,
      reserve: async () =>
        Object.assign((strings: TemplateStringsArray) => send(strings[0] ?? ''), {
          unsafe: send,
          release: () => {
            seen.released += 1;
          },
        }),
      close: async () => {
        seen.closed += 1;
      },
    };
  };
  return { seen, open };
}

const readsOn = (
  open: () => BunSqlDriver,
  connections = 1,
  onStandby?: (leave: () => boolean) => void,
): PreparedReads =>
  preparedReads({
    connections,
    open,
    onStandby,
    demand: trackPool(connections),
    profile: poolProfileFor('web'),
    deadlineMs: 0,
  });

const inThree = async () => IN_THREE;

/** Reads `fragment` until the next one is sent in one flush. */
async function warm(reads: PreparedReads, fragment: SqlFragment, connections = 1): Promise<void> {
  for (let turn = 0; turn < WARM_READS_PER_CONNECTION * connections; turn += 1) {
    expect(await reads.readFramed<unknown>(SETTINGS, fragment, inThree)).toEqual(IN_THREE);
  }
}

const read = sql`select id from plans where owner = ${`a'b\\c;d"e`}`;

describe('the pool beside it met a demoted primary', () => {
  test('the next read opens new connections, and the old ones may finish first', async () => {
    const { seen, open } = fakePool();
    const reads = readsOn(open);
    await warm(reads, read);
    await reads.readFramed<unknown>(SETTINGS, read, inThree);
    reads.moveOff();
    expect(seen.closed).toBe(1);
    // Its statements were prepared on the connections that went, so it warms up again.
    await warm(reads, read);
    expect(await reads.readFramed<unknown>(SETTINGS, read, inThree)).toEqual(ROWS);
    expect(seen.opened).toBe(2);
  });

  test('a read answered by a standby says so once, however many follow; a primary never does', async () => {
    let standby = false;
    const { open } = fakePool((text) =>
      text.includes('pg_is_in_recovery()') ? [{ standby }] : undefined,
    );
    let told = 0;
    const reads = readsOn(open, 1, () => {
      told += 1;
    });
    await warm(reads, read);
    const answered = () => reads.readFramed<unknown>(SETTINGS, read, inThree);
    expect(await answered()).toEqual(ROWS);
    expect(told).toBe(0);
    standby = true;
    for (let turn = 0; turn < 5; turn += 1) expect(await answered()).toEqual(ROWS);
    expect(told).toBe(1);
  });

  test('an answer that comes late leaves the connections it was asked about, and no newer ones', async () => {
    const { seen, open } = fakePool((text) =>
      text.includes('pg_is_in_recovery()') ? [{ standby: true }] : undefined,
    );
    const late: (() => boolean)[] = [];
    const reads = readsOn(open, 1, (leave) => late.push(leave));
    const answered = async () => {
      await warm(reads, read);
      await reads.readFramed<unknown>(SETTINGS, read, inThree);
    };
    await answered();
    const [leave] = late;
    if (leave === undefined) expect.unreachable('the standby was not told of');
    // The pool beside it moved them first, and the next reads opened new ones.
    reads.moveOff();
    await answered();
    expect([leave(), seen.opened, seen.closed]).toEqual([false, 2, 1]);

    const early: (() => boolean)[] = [];
    const others = readsOn(open, 1, (go) => early.push(go));
    await warm(others, read);
    await others.readFramed<unknown>(SETTINGS, read, inThree);
    expect([early[0]?.(), early[0]?.(), seen.closed]).toEqual([true, false, 2]);
  });

  test('close waits for the reads still under way on connections it moved off', async () => {
    const drained = Promise.withResolvers<void>();
    const { seen, open } = fakePool();
    const reads = readsOn(() => {
      const pool = open();
      const closed = pool.close.bind(pool);
      return { ...pool, close: (options) => closed(options).then(() => drained.promise) };
    });
    await warm(reads, read);
    await reads.readFramed<unknown>(SETTINGS, read, inThree);
    reads.moveOff();
    // No read opened others since, so there is no pool in force to wait for.
    let closed = false;
    const closing = reads.close().then(() => {
      closed = true;
    });
    await Bun.sleep(0);
    expect([closed, seen.opened, seen.closed]).toEqual([false, 1, 1]);
    drained.resolve();
    await closing;
  });

  test('one that opened nothing has nothing to close', () => {
    const { seen, open } = fakePool();
    readsOn(open).moveOff();
    expect([seen.opened, seen.closed]).toEqual([0, 0]);
  });
});

describe('what is sent', () => {
  test('the transaction, its settings and the read go together, every value bound', async () => {
    const { seen, open } = fakePool();
    const reads = readsOn(open);
    await warm(reads, read);
    expect(seen.opened).toBe(0);
    expect(await reads.readFramed<unknown>(SETTINGS, read, inThree)).toEqual(ROWS);
    expect(seen.sent).toEqual([
      'BEGIN READ ONLY',
      'select set_config($1, $2, true), set_config($3, $4, true), pg_is_in_recovery() as standby',
      'select id from plans where owner = $1',
      'COMMIT',
    ]);
    expect(seen.values).toEqual([
      ...['x.tenant', 'acme', 'plan_cache_mode', 'force_custom_plan'],
      `a'b\\c;d"e`,
    ]);
    expect(seen.released).toBe(1);
  });

  test('two statements in one text go as before, since they have no prepared form', async () => {
    const { seen, open } = fakePool();
    const reads = readsOn(open);
    const two = raw('select 1; select 2');
    for (let turn = 0; turn < 10; turn += 1) {
      expect(await reads.readFramed<unknown>(SETTINGS, two, inThree)).toEqual(IN_THREE);
    }
    expect(seen.opened).toBe(0);
  });

  test('a client prepares a bounded number of texts, and sends the others as before', async () => {
    const { seen, open } = fakePool();
    const reads = readsOn(open);
    for (let at = 0; at <= PREPARED_TEXTS_MAX; at += 1) {
      const one = raw(`select ${at}`);
      await warm(reads, one);
      const last = at === PREPARED_TEXTS_MAX;
      expect(await reads.readFramed<unknown>(SETTINGS, one, inThree)).toEqual(
        last ? IN_THREE : ROWS,
      );
    }
    expect(seen.sent.filter((text) => text === 'COMMIT')).toHaveLength(PREPARED_TEXTS_MAX);
  });

  test('a value that cannot be sent takes no connection with it', async () => {
    const { seen, open } = fakePool();
    const reads = readsOn(open);
    const bad = sql`select ${new Date(Number.NaN)}`;
    await warm(reads, bad);
    await expect(reads.readFramed<unknown>(SETTINGS, bad, inThree)).rejects.toThrow();
    await warm(reads, read);
    expect(await reads.readFramed<unknown>(SETTINGS, read, inThree)).toEqual(ROWS);
    expect(seen.released).toBe(1);
  });
});

describe('when it is not', () => {
  test('no connection is free: the read goes as before and waits for none', async () => {
    let answer: ((rows: unknown) => void) | undefined;
    const { open } = fakePool((text) =>
      text.startsWith('select id') && answer === undefined
        ? new Promise((resolve) => {
            answer = resolve;
          })
        : undefined,
    );
    const reads = readsOn(open);
    await warm(reads, read);
    const first = reads.readFramed<unknown>(SETTINGS, read, inThree);
    expect(await reads.readFramed<unknown>(SETTINGS, read, inThree)).toEqual(IN_THREE);
    answer?.(ROWS);
    expect(await first).toEqual(ROWS);
    expect(await reads.readFramed<unknown>(SETTINGS, read, inThree)).toEqual(ROWS);
  });

  test('a connection that cannot be opened: nothing was sent, so the read goes as before', async () => {
    const reads = readsOn(() => ({
      unsafe: async () => [],
      reserve: () => Promise.reject(new Error('too many connections')),
      close: async () => undefined,
    }));
    await warm(reads, read);
    expect(await reads.readFramed<unknown>(SETTINGS, read, inThree)).toEqual(IN_THREE);
  });

  test('a migration changed the plan: the read is sent once more, as before', async () => {
    const { seen, open } = fakePool((text) => {
      if (text.startsWith('select id')) return serverError('0A000', 'RevalidateCachedQuery');
      return text === 'COMMIT' ? Object.assign([], { command: 'ROLLBACK' }) : undefined;
    });
    const reads = readsOn(open);
    await warm(reads, read);
    let repeats = 0;
    const again = async () => {
      repeats += 1;
      return IN_THREE;
    };
    expect(await reads.readFramed<unknown>(SETTINGS, read, again)).toEqual(IN_THREE);
    expect(repeats).toBe(1);
    expect(seen.released).toBe(1);
  });

  test('a caller already answered sends nothing, and gets the reason it was answered with', async () => {
    const { seen, open } = fakePool();
    const reads = readsOn(open);
    await warm(reads, read);
    const reason = new UltimateError({ code: 'X_TIMEOUT', cause: 'too late', fix: 'ask again' });
    const answered = new AbortController();
    answered.abort(reason);
    const refused = await runWithContext(ctxOf({ signal: answered.signal }), () =>
      reads.readFramed<unknown>(SETTINGS, read, inThree).catch((error: unknown) => error),
    );
    expect(refused).toBe(reason);
    expect(seen.sent).toEqual([]);
  });
});

describe('a refusal', () => {
  test('of any other kind is the caller’s, and the read is not repeated', async () => {
    for (const refusal of [
      serverError('0A000', 'something_unsupported'),
      serverError('57014', 'ProcessInterrupts'),
    ]) {
      const { seen, open } = fakePool((text) => {
        if (text.startsWith('select id')) return refusal;
        return text === 'COMMIT' ? Object.assign([], { command: 'ROLLBACK' }) : undefined;
      });
      const reads = readsOn(open);
      await warm(reads, read);
      const never = async (): Promise<never> => expect.unreachable('sent twice');
      await expect(reads.readFramed<unknown>(SETTINGS, read, never)).rejects.toMatchObject({
        sourceError: refusal,
      });
      expect(seen.released).toBe(1);
      expect(seen.closed).toBe(0);
    }
  });

  test('of the settings never answers rows, though the read did', async () => {
    const refusal = serverError('42704', 'set_config_option');
    const { open } = fakePool((text) => (text.includes('set_config') ? refusal : undefined));
    const reads = readsOn(open);
    await warm(reads, read);
    await expect(reads.readFramed<unknown>(SETTINGS, read, inThree)).rejects.toMatchObject({
      sourceError: refusal,
    });
  });

  test('of the COMMIT closes the connections: nobody else is handed one that may be mid-transaction', async () => {
    let lost = true;
    const { seen, open } = fakePool((text) =>
      text === 'COMMIT' && lost ? new Error('connection closed') : undefined,
    );
    const reads = readsOn(open);
    await warm(reads, read);
    await expect(reads.readFramed<unknown>(SETTINGS, read, inThree)).rejects.toThrow();
    expect([seen.released, seen.closed]).toEqual([0, 1]);
    lost = false;
    await warm(reads, read);
    expect(await reads.readFramed<unknown>(SETTINGS, read, inThree)).toEqual(ROWS);
    expect(seen.opened).toBe(2);
  });
});

test('a pool is split for the roles that answer people, and only where it is large enough', () => {
  expect(preparedShare('web', 20)).toBe(5);
  expect(preparedShare('sync', 10)).toBe(2);
  expect(preparedShare('web', 8)).toBe(2);
  expect(preparedShare('web', 7)).toBe(0);
  expect(preparedShare('worker', 20)).toBe(0);
  expect(preparedShare('migrate', 20)).toBe(0);
});
