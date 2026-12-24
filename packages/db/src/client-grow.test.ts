// A worker's pool raised once its start knows every queue it serves: the pool in place finishes what
// it admitted, never cut off, and the next statement opens the larger one — `grow` on the Postgres
// client. The fake refuses what it was not yet sent once closed, as `Bun.SQL` does
// (`client-grow.live.test.ts` is the real one).

import { afterEach, describe, expect, test } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import { postgresClient } from './client';
import { sql } from './sql';

const TEST_URL = 'postgres://app@127.0.0.1:5432/ultimate_test';

// `Bun.SQL` is writable but not configurable, so the seam is assignment plus an afterEach restore.
const host = globalThis as unknown as { Bun: { SQL: unknown } };
const realBunSql = host.Bun.SQL;

afterEach(() => {
  host.Bun.SQL = realBunSql;
});

interface Opened {
  readonly max: unknown;
  readonly closes: unknown[];
}

const closedConnection = (): Error =>
  Object.assign(new TypeError('Connection closed'), { code: 'ERR_POSTGRES_CONNECTION_CLOSED' });

/** Every pool `Bun.SQL` was asked to open, with its `max` and the options each `close` was given. */
function installFakeSql(): Opened[] {
  const opened: Opened[] = [];
  host.Bun.SQL = class {
    readonly #mine: Opened;
    constructor(_url: string, options: Readonly<Record<string, unknown>>) {
      this.#mine = { max: options['max'], closes: [] };
      opened.push(this.#mine);
    }
    /** On the wire one turn after it was asked for: a close in between refuses it. */
    async #sent(): Promise<void> {
      await Promise.resolve();
      if (this.#mine.closes.length > 0) throw closedConnection();
    }
    async unsafe(): Promise<unknown> {
      await this.#sent();
      return [];
    }
    async reserve(): Promise<unknown> {
      await this.#sent();
      return { unsafe: async () => [], release: () => undefined };
    }
    async close(options?: unknown): Promise<void> {
      this.#mine.closes.push(options);
    }
  };
  return opened;
}

const worker = (max: number) => postgresClient({ url: TEST_URL, role: 'worker', profile: { max } });

describe('grow', () => {
  test('queues [default] + a mail job: the 11 the boot built becomes 19, the old pool drained', async () => {
    const opened = installFakeSql();
    const client = worker(11);
    await client.query(sql`select 1`);
    expect(client.grow(19)).toBe(true);
    expect(client.profile.max).toBe(19);
    await client.query(sql`select 1`);
    expect(opened.map((pool) => pool.max)).toEqual([11, 19]);
    // Idle, so closed at once; `closes` holds one call however long the driver may take.
    expect(opened[0]?.closes).toHaveLength(1);
    expect(opened[1]?.closes).toEqual([]);
  });

  test('statements and pins asked for in the same turn are answered by the pool they asked', async () => {
    const opened = installFakeSql();
    const client = worker(4);
    const asked = [client.query(sql`select 1`), client.execute(sql`select 2`)];
    const pinned = client.reserve();
    expect(client.grow(8)).toBe(true);

    await Promise.all(asked);
    const pin = await pinned;
    // Held: the pool it came from is still open, and its next statement goes out on it.
    expect(await pin.query(sql`select 3`)).toEqual([]);
    expect(opened.map((pool) => pool.closes.length)).toEqual([0]);
    pin.release();
    await client.query(sql`select 4`);
    expect(opened.map((pool) => pool.closes.length)).toEqual([1, 0]);
  });

  test('close() waits for the replaced pool, and for every one of them', async () => {
    const opened = installFakeSql();
    const client = worker(1);
    const pins = [await client.reserve()];
    client.grow(2);
    pins.push(await client.reserve());
    client.grow(3);

    let closed = false;
    const closing = client.close().then(() => {
      closed = true;
    });
    pins[1]?.release();
    await Bun.sleep(0);
    expect(closed).toBe(false);
    pins[0]?.release();
    await closing;
    expect(opened.map((pool) => pool.closes.length)).toEqual([1, 1]);
    // Nothing left to wait for: a second close is a no-op.
    await client.close();
  });

  test('work past the drain budget is cut, and close() says it was', async () => {
    const opened = installFakeSql();
    const armed: { fire: () => void; ms: number }[] = [];
    const client = postgresClient({
      url: TEST_URL,
      role: 'worker',
      profile: { max: 1, drainTimeoutMs: 4_000 },
      schedule: (fire, ms) => {
        armed.push({ fire, ms });
        return () => undefined;
      },
    });
    await client.reserve();
    client.grow(2);
    const closing = client.close().then(
      () => 'closed',
      (error: unknown) => (isUltimateError(error) ? error.code : 'uncoded'),
    );
    await Bun.sleep(0);
    expect(opened[0]?.closes).toEqual([]);
    armed.find((timer) => timer.ms === 4_000)?.fire();
    expect(await closing).toBe('X_DB_DRAIN_TIMEOUT');
    expect(opened[0]?.closes).toHaveLength(1);
  });

  test('before the first statement, no pool is closed: the first one opens at the new size', async () => {
    const opened = installFakeSql();
    const client = worker(11);
    expect(client.grow(19)).toBe(true);
    await client.query(sql`select 1`);
    expect(opened).toEqual([{ max: 19, closes: [] }]);
  });

  test('never shrinks, and the same size is no change', async () => {
    const opened = installFakeSql();
    const client = worker(11);
    await client.query(sql`select 1`);
    expect(client.grow(11)).toBe(false);
    expect(client.grow(4)).toBe(false);
    await client.query(sql`select 1`);
    expect(client.profile.max).toBe(11);
    expect(opened).toEqual([{ max: 11, closes: [] }]);
  });

  test('refuses a size that is not a whole number of 1 or more', () => {
    installFakeSql();
    expect(() => worker(11).grow(Number.NaN)).toThrow();
  });
});
