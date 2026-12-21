// The retry budget `withTransaction` opens against: what a lost serialization race re-runs, what
// it refuses to re-run, and what a budget that is not a whole count does before anything opens.
// Its own file because `transaction.test.ts` is at the 500-line ceiling. On the real embedded
// database (issue #1781): every `40001` and `23505` here is the server's own, raised inside a real
// transaction, and what an attempt wrote is read back to see which attempt's work survived.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { DbStatementEvent } from '@ultimat3/core';
import { resetInstrumentation, subscribe } from '@ultimat3/core';
import { setDbClient } from './client';
import type { DbError } from './errors';
import { pgliteClient } from './pglite';
import { raw, sql } from './sql';
import { withTransaction } from './transaction';
import type { DbTx } from './transaction-options';

// A WASM compile plus an initdb, against bun's 5s default — a hang detector, not a budget.
const PGLITE_BOOT_MS = 30_000;
const client = pgliteClient();
let seen: DbStatementEvent[] = [];
/** The statements sent since the case began, as the server received them. */
const texts = (): readonly string[] => seen.map((event) => event.text);

/** The server's own `40001`, from inside the transaction — what a lost race arrives as. */
const loseRace = async (tx: DbTx): Promise<void> => {
  await tx.execute(
    raw(`do $$ begin raise exception 'could not serialize access' using errcode = '40001'; end $$`),
  );
};

/** One row per attempt: whichever survives is the attempt that committed. */
const record = async (tx: DbTx, attempt: number): Promise<void> => {
  await tx.execute(sql`insert into retry_ledger (attempt) values (${attempt})`);
};

const survivors = async (): Promise<readonly number[]> =>
  (await client.query<{ attempt: number }>(sql`select attempt from retry_ledger order by 1`)).map(
    (row) => row.attempt,
  );

beforeAll(async () => {
  await client.execute(sql`create table retry_ledger (attempt int primary key)`);
}, PGLITE_BOOT_MS);

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  await client.execute(sql`truncate retry_ledger`);
  setDbClient(client);
  seen = [];
  subscribe('db.statement', (event) => void seen.push(event.payload));
});

// The ambient client and the bus are process state: left installed, the next file on a shared
// worker starts with this file's client as its `db()` and this file's subscriber on its bus.
afterEach(() => {
  setDbClient(undefined);
  resetInstrumentation();
});

describe('retry', () => {
  test('no retry by default, so adding the option changed nothing that already shipped', async () => {
    let attempts = 0;

    const caught = (await withTransaction(async (tx) => {
      attempts += 1;
      await loseRace(tx);
    }).catch((error: unknown) => error)) as DbError;

    expect(attempts).toBe(1);
    expect(caught.code).toBe('X_DB_SERIALIZATION_FAILURE');
    // The driver's own error, unwrapped: nothing was exhausted, so the instruction is "add a
    // budget", never "raise the one you have".
    expect(caught.fix).toContain('withTransaction(fn, { retry: 3 })');
    expect(caught.cause).not.toContain('attempts');
  });

  test('a lost serialization race re-runs fn from the top and can succeed', async () => {
    // Under SERIALIZABLE a 40001 is normal traffic: at 200 tps ~3% of transactions hit one, and
    // before this every one of them surfaced to the user as "cannot reach the database".
    let attempts = 0;

    const result = await withTransaction(
      async (tx) => {
        attempts += 1;
        await record(tx, attempts);
        if (attempts < 3) await loseRace(tx);
        return 'committed';
      },
      { retry: 3, isolation: 'serializable' },
    );

    expect(result).toBe('committed');
    expect(attempts).toBe(3);
    // The two lost attempts' writes went with their ROLLBACKs; only the third's is durable.
    expect(await survivors()).toEqual([3]);
    expect(texts().filter((text) => text.startsWith('BEGIN'))).toHaveLength(3);
    expect(texts().filter((text) => text === 'ROLLBACK')).toHaveLength(2);
    expect(texts().filter((text) => text === 'COMMIT')).toHaveLength(1);
  });

  test('the undos of a failed attempt fire before the next one starts', async () => {
    const order: string[] = [];
    let attempts = 0;

    await withTransaction(
      async (tx) => {
        attempts += 1;
        order.push(`attempt ${attempts}`);
        tx.onRollback(() => order.push(`undo ${attempts}`));
        if (attempts === 1) await loseRace(tx);
      },
      { retry: 1 },
    );

    // An undo that ran after the retry had already started would be reverting the retry's work.
    expect(order).toEqual(['attempt 1', 'undo 1', 'attempt 2']);
  });

  test('anything that is not a serialization failure is thrown on the first attempt', async () => {
    await client.execute(sql`insert into retry_ledger (attempt) values (1)`);
    let attempts = 0;

    const caught = (await withTransaction(
      async (tx) => {
        attempts += 1;
        await record(tx, 1);
      },
      { retry: 5 },
    ).catch((error: unknown) => error)) as DbError;

    // Re-running a unique violation produces the same unique violation, five more times.
    expect(attempts).toBe(1);
    expect(caught.code).not.toBe('X_DB_SERIALIZATION_FAILURE');
    expect(caught.message).toContain('23505');
  });

  test('an exhausted budget names the attempt count and keeps the last driver error', async () => {
    let attempts = 0;

    const caught = (await withTransaction(
      async (tx) => {
        attempts += 1;
        await loseRace(tx);
      },
      { retry: 2 },
    ).catch((error: unknown) => error)) as DbError;

    expect(attempts).toBe(3);
    expect(caught.code).toBe('X_DB_SERIALIZATION_FAILURE');
    expect(caught.cause).toContain('all 3 attempts');
    expect(caught.meta).toMatchObject({ attempts: 3 });
  });

  test('retry inside another transaction is refused, never silently dropped', async () => {
    // Measured against Postgres 17: a 40001 aborts the WHOLE transaction, so the
    // `ROLLBACK TO SAVEPOINT` that would start attempt two answers `25P01`. There is nothing to
    // retry into, and an author who believes they have a budget they do not have is worse off.
    await expect(
      withTransaction(async () => {
        await withTransaction(async () => undefined, { retry: 3 });
      }),
    ).rejects.toThrow('X_INVARIANT');
  });

  test('a retry budget that is not a whole count is refused before the BEGIN', async () => {
    // `attempts = retry + 1` made the loop body unreachable for anything <= -1: `fn` ran ZERO
    // times, nothing was opened, and the caller got X_DB_SERIALIZATION_FAILURE reading "lost its
    // serialization race on all 0 attempts" for a transaction that never existed. `NaN` is the
    // arrival that matters — it is `Number(process.env.DB_RETRY)` when the var is unset.
    for (const retry of [-1, Number.NaN, 1.5, Number.POSITIVE_INFINITY]) {
      let ran = 0;
      const caught = (await withTransaction(
        async () => {
          ran += 1;
        },
        { retry },
      ).catch((error: unknown) => error)) as DbError;

      expect(caught.code).toBe('X_INVARIANT');
      expect(ran).toBe(0);
      expect(texts()).toEqual([]);
    }
  });

  test('retry: 0 nested is fine — it is the default, not a request', async () => {
    await withTransaction(async () => {
      await withTransaction(async (tx) => record(tx, 1), { retry: 0 });
    });

    expect(texts()).toContain('SAVEPOINT x_sp_1');
    expect(await survivors()).toEqual([1]);
  });
});

// Until 2026-08-23 the loop re-ran with NO wait between attempts, which is the failure mode it
// exists to fix stated twice: two transactions that deadlocked re-collide inside the same
// microsecond, and a budget of 8 is spent in one round trip's worth of wall clock.
describe('the wait between attempts', () => {
  /** Every wait the loop took, in order. Nothing else in this file can see one. */
  const recorder = (): { waits: number[]; sleep: (ms: number) => Promise<void> } => {
    const waits: number[] = [];
    return {
      waits,
      sleep: async (ms) => {
        waits.push(ms);
      },
    };
  };

  test('nobody asked for a retry, so nothing waits — the default is untouched', async () => {
    const { waits, sleep } = recorder();

    await withTransaction(loseRace, { sleep }).catch(() => undefined);

    // The hard constraint of the change: an app that never opted in sees no wait, ever.
    expect(waits).toEqual([]);
  });

  test('each re-run waits, and the attempt that gives up does not', async () => {
    const { waits, sleep } = recorder();

    await withTransaction(loseRace, { retry: 2, sleep, random: () => 1 }).catch(() => undefined);

    // Three attempts, two waits: sleeping after the last one spends a caller's deadline on a
    // wait nothing follows.
    expect(waits).toEqual([10, 20]);
  });

  test('a re-run that succeeds waits once, before it', async () => {
    const { waits, sleep } = recorder();
    let attempts = 0;

    const result = await withTransaction(
      async (tx) => {
        attempts += 1;
        if (attempts < 2) await loseRace(tx);
        return 'committed';
      },
      { retry: 3, sleep, random: () => 0.5 },
    );

    expect(result).toBe('committed');
    expect(waits).toEqual([5]);
  });

  test('a failure that is not a lost race never waits, however large the budget', async () => {
    const { waits, sleep } = recorder();
    await client.execute(sql`insert into retry_ledger (attempt) values (1)`);

    await withTransaction(async (tx) => record(tx, 1), {
      retry: 5,
      sleep,
      random: () => 1,
    }).catch(() => undefined);

    expect(waits).toEqual([]);
  });

  test('the wait lands BETWEEN the attempts, never after the ROLLBACK of the last', async () => {
    const order: string[] = [];
    let attempts = 0;

    await withTransaction(
      async (tx) => {
        attempts += 1;
        order.push(`attempt ${attempts}`);
        if (attempts < 3) await loseRace(tx);
      },
      {
        retry: 3,
        random: () => 1,
        sleep: async (ms) => {
          order.push(`wait ${ms}`);
        },
      },
    );

    expect(order).toEqual(['attempt 1', 'wait 10', 'attempt 2', 'wait 20', 'attempt 3']);
  });
});
