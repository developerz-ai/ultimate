// A worker's pool raised once its start knows every queue it serves: the pool in place is drained,
// never cut off, and the next statement opens the larger one — `grow` on the Postgres client.

import { afterEach, describe, expect, test } from 'bun:test';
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

/** Every pool `Bun.SQL` was asked to open, with its `max` and the options each `close` was given. */
function installFakeSql(): Opened[] {
  const opened: Opened[] = [];
  host.Bun.SQL = class {
    readonly #mine: Opened;
    constructor(_url: string, options: Readonly<Record<string, unknown>>) {
      this.#mine = { max: options['max'], closes: [] };
      opened.push(this.#mine);
    }
    async unsafe(): Promise<unknown> {
      return [];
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
    // Within the worker's drain budget (15 s), in seconds — never `closeRetiredPool`'s 1 s cut.
    expect(opened[0]?.closes).toEqual([{ timeout: 15 }]);
    expect(opened[1]?.closes).toEqual([]);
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
