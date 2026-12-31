// Single responsibility: which handle a statement lands on. The test that matters is
// read-your-writes — write a row, read it back in the same scope, and the read must be the
// primary's; a replica-routing layer that gets this wrong is a data-correctness bug worse than the
// capacity problem it was built to solve.

import { describe, expect, test } from 'bun:test';
import { type Clock, renderThrowable } from '@ultimat3/core';
import { db, isReservable, setDbClient } from './client';
import { canCopyIn } from './copy-in';
import { driverError } from './errors';
import { type RecordingClient, recordingClient } from './fake';
import { reservableOver } from './fake-reservable-fixture';
import { isExpectedStandby } from './pool-failover';
import { replicatedClient } from './replica-client';
import { withReplicaReads } from './replica-scope';
import { sql } from './sql';
import { sqlState } from './sqlstate';
import { withTransaction } from './transaction';

interface Pair {
  readonly primary: RecordingClient;
  readonly replica: RecordingClient;
}

const pair = (): Pair => ({ primary: recordingClient(), replica: recordingClient() });

/** Monotonic time a test drives by hand; `now` is milliseconds since this fixture was made. */
function fakeClock(): Clock & { advance(ms: number): void } {
  let ms = 0;
  return {
    now: () => new Date(ms),
    monotonic: () => ms,
    advance(by: number): void {
      ms += by;
    },
  };
}

describe('which client may be a standby', () => {
  test('the replica, and not one that is the primary as well: its refused write is a failover', () => {
    const { primary, replica } = pair();
    replicatedClient(primary, replica);
    expect([primary, replica].map(isExpectedStandby)).toEqual([false, true]);
    replicatedClient(primary, primary);
    expect(isExpectedStandby(primary)).toBe(false);
    // Promoted, and paired again as what it is now.
    replicatedClient(replica, replica);
    expect(isExpectedStandby(replica)).toBe(false);
  });
});

describe('read-your-writes', () => {
  test('a read after a write in the same scope is the primary`s, never the replica`s', async () => {
    const { primary, replica } = pair();
    const client = replicatedClient(primary, replica);

    await withReplicaReads(async () => {
      await client.execute(sql`insert into posts (id) values (${'p1'})`);
      await client.query(sql`select * from posts where id = ${'p1'}`);
    });

    expect(replica.texts).toEqual([]);
    expect(primary.texts.some((text) => text.startsWith('insert into posts'))).toBe(true);
    expect(primary.texts.some((text) => text.startsWith('select * from posts'))).toBe(true);
  });

  test('the write is seen across an await, at any depth — it is a scope, not a parameter', async () => {
    const { primary, replica } = pair();
    const client = replicatedClient(primary, replica);

    await withReplicaReads(async () => {
      // Three frames and two microtasks below the scope, which is where a repository's write is.
      const write = async (): Promise<void> => {
        await Promise.resolve();
        await client.execute(sql`update posts set likes = likes + 1`);
      };
      await write();
      await Promise.resolve();
      await client.query(sql`select likes from posts`);
    });

    expect(replica.texts).toEqual([]);
  });

  test('a nested scope does not un-write the scope that already wrote', async () => {
    const { primary, replica } = pair();
    const client = replicatedClient(primary, replica);

    await withReplicaReads(async () => {
      await client.execute(sql`insert into posts (id) values (${'p1'})`);
      await withReplicaReads(async () => {
        await client.query(sql`select * from posts`);
      });
    });

    expect(replica.texts).toEqual([]);
  });
});

describe('routing', () => {
  test('with no scope open nothing routes — a replica costs an unconfigured caller nothing', async () => {
    const { primary, replica } = pair();
    const client = replicatedClient(primary, replica);

    await client.query(sql`select 1`);

    expect(replica.texts).toEqual([]);
    expect(primary.texts).toEqual(['select 1']);
    expect(client.stats).toMatchObject({ replica: 0, primary: 1, fallbacks: 0 });
  });

  test('a plain read inside a clean scope is the replica`s', async () => {
    const { primary, replica } = pair();
    const client = replicatedClient(primary, replica);

    await withReplicaReads(() => client.query(sql`select id from posts where org_id = ${'o1'}`));

    expect(replica.texts).toEqual(['select id from posts where org_id = $1']);
    expect(primary.texts).toEqual([]);
    expect(client.stats).toMatchObject({ replica: 1, primary: 0 });
  });

  test('a CTE read routes, and a CTE that writes does not', async () => {
    const { primary, replica } = pair();
    const client = replicatedClient(primary, replica);

    await withReplicaReads(() => client.query(sql`with recent as (select 1) select * from recent`));
    await withReplicaReads(() =>
      client.query(sql`with done as (update posts set x = 1 returning *) select * from done`),
    );

    expect(replica.texts).toEqual(['with recent as (select 1) select * from recent']);
    expect(primary.texts).toHaveLength(1);
  });

  test('a reservation is always the primary`s, and only exists when the primary has one', async () => {
    const { primary, replica } = pair();
    const pinned = reservableOver(primary);
    const client = replicatedClient(pinned.client, replica);

    expect(isReservable(client)).toBe(true);
    if (!isReservable(client)) expect.unreachable('the wrapper dropped a reservable primary');
    using connection = await client.reserve();
    await connection.query(sql`select 1`);

    expect(pinned.pins.reserves).toBe(1);
    expect(replica.texts).toEqual([]);
    // A pooled primary that cannot pin must not gain the ability by being wrapped.
    expect(isReservable(replicatedClient(primary, replica))).toBe(false);
  });
});

describe('a replica that will not answer', () => {
  test('falls back to the primary with the same answer, and says so', async () => {
    const { primary, replica } = pair();
    primary.on('select id', { rows: [{ id: 'p1' }] });
    replica.on('select id', { rows: undefined });
    const failing: typeof replica = {
      ...replica,
      query: async () => {
        throw new TypeError('connection refused');
      },
    };
    const client = replicatedClient(primary, failing);

    const rows = await withReplicaReads(() => client.query<{ id: string }>(sql`select id from p`));

    expect(rows).toEqual([{ id: 'p1' }]);
    expect(client.stats.fallbacks).toBe(1);
    expect(client.stats.primary).toBe(1);
  });

  test('parks after three in a row, so an outage costs three doubled reads and not every read', async () => {
    const { primary, replica } = pair();
    let attempts = 0;
    const failing: typeof replica = {
      ...replica,
      query: async () => {
        attempts += 1;
        throw new TypeError('connection refused');
      },
    };
    const clock = fakeClock();
    const client = replicatedClient(primary, failing, { clock, breakerCooldownMs: 10_000 });

    for (let index = 0; index < 6; index += 1) {
      await withReplicaReads(() => client.query(sql`select 1`));
    }

    expect(attempts).toBe(3);
    expect(client.stats.parked).toBe(true);

    clock.advance(10_001);
    expect(client.stats.parked).toBe(false);
    await withReplicaReads(() => client.query(sql`select 1`));
    expect(attempts).toBe(4);
  });
});

describe('withTransaction over a replicated client', () => {
  test('every statement in it is the primary`s, and so is every read after it', async () => {
    const { primary, replica } = pair();
    const pinned = reservableOver(primary);
    const client = replicatedClient(pinned.client, replica);
    setDbClient(client);

    try {
      await withReplicaReads(async () => {
        await withTransaction(async (tx) => {
          await tx.query(sql`select id from posts`);
          await tx.execute(sql`insert into posts (id) values (${'p1'})`);
        });
        // The transaction committed; the request goes on. This read must NOT be a replica's.
        await db().query(sql`select id from posts`);
      });
    } finally {
      setDbClient(undefined);
    }

    expect(replica.texts).toEqual([]);
    expect(primary.texts).toContain('BEGIN');
    expect(primary.texts).toContain('COMMIT');
    expect(pinned.pins.reserves).toBe(1);
    expect(pinned.pins.releases).toBe(1);
  });

  test('a `readOnly: true` transaction leaves the scope clean, so later reads still route', async () => {
    const { primary, replica } = pair();
    const pinned = reservableOver(primary);
    const client = replicatedClient(pinned.client, replica);
    setDbClient(client);

    try {
      await withReplicaReads(async () => {
        await withTransaction(async (tx) => void (await tx.query(sql`select 1`)), {
          readOnly: true,
        });
        await db().query(sql`select id from posts`);
      });
    } finally {
      setDbClient(undefined);
    }

    expect(replica.texts).toEqual(['select id from posts']);
  });
});

/**
 * A circuit breaker is two comparisons and nothing else: `consecutiveFailures >= limit` opens it,
 * `clock.monotonic() < parkedUntil` holds it open. Both are false for every input when the number
 * behind them is `NaN` — so a breaker built from `Number(process.env.REPLICA_BREAKER_FAILURES)` on
 * an unset variable never opens, and every read keeps going to a replica that is failing.
 */
describe('the breaker numbers are screened where the client is built', () => {
  const buildWith = (options: Record<string, number>): string => {
    const { primary, replica } = pair();
    try {
      replicatedClient(primary, replica, options);
    } catch (error) {
      return renderThrowable(error);
    }
    return 'no-error-thrown';
  };

  test.each([Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 1.5])(
    'refuses breakerFailures %p, naming it',
    (breakerFailures) => {
      const rendered = buildWith({ breakerFailures });
      expect(rendered).toContain('X_INVARIANT');
      expect(rendered).toContain('breakerFailures');
    },
  );

  test.each([Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 1.5])(
    'refuses breakerCooldownMs %p, naming it',
    (breakerCooldownMs) => {
      const rendered = buildWith({ breakerCooldownMs });
      expect(rendered).toContain('X_INVARIANT');
      expect(rendered).toContain('breakerCooldownMs');
    },
  );

  test('real numbers still build a client', () => {
    const { primary, replica } = pair();
    expect(
      typeof replicatedClient(primary, replica, { breakerFailures: 3, breakerCooldownMs: 5_000 })
        .execute,
    ).toBe('function');
  });
});

/**
 * The fallback counted EVERY replica failure, so a caller's own bad statement — a failed cast, a
 * syntax error, its own statement timeout — was retried on the primary and fed the breaker: three
 * bad casts parked a healthy replica for ten seconds, and every failing read cost twice. Only a
 * failure that says the REPLICA could not answer falls back.
 */
describe('a statement the replica answered with a refusal of the statement itself', () => {
  const failingWith = (state: string | undefined) => {
    const { primary, replica } = pair();
    let attempts = 0;
    const failing: typeof replica = {
      ...replica,
      query: async () => {
        attempts += 1;
        // `driverError` is what the pooled funnel throws, so the test sees what production sees.
        throw driverError(
          'select $1::uuid',
          state === undefined ? new TypeError('refused') : { errno: state, message: 'refused' },
        );
      },
    };
    const client = replicatedClient(primary, failing);
    return { client, primary, attempts: () => attempts };
  };

  test.each(['22P02', '42601', '57014'])(
    '%s is rethrown, never retried, never counted',
    async (state) => {
      const { client, primary } = failingWith(state);
      for (let turn = 0; turn < 3; turn += 1) {
        const caught = await withReplicaReads(() =>
          client.query(sql`select ${'not-a-uuid'}::uuid`),
        ).catch((error: unknown) => error);
        expect(sqlState(caught)).toBe(state);
      }
      expect(client.stats).toMatchObject({ fallbacks: 0, parked: false, primary: 0 });
      expect(primary.texts).toEqual([]);
    },
  );

  test.each(['08006', '57P01', '57P03', '40001', '25006', undefined])(
    '%p is the replica failing, so it falls back and counts',
    async (state) => {
      const { client } = failingWith(state);
      await withReplicaReads(() => client.query(sql`select 1`));
      expect(client.stats.fallbacks).toBe(1);
    },
  );
});

describe('a function that writes, behind a read`s verb', () => {
  test('the standby refuses it, the primary runs it, and the scope HAS written', async () => {
    const { primary, replica } = pair();
    const standby: typeof replica = {
      ...replica,
      query: (fragment) =>
        fragment.text.includes('raise_price')
          ? Promise.reject(driverError(fragment.text, { errno: '25006', message: 'read-only' }))
          : replica.query(fragment),
    };
    const client = replicatedClient(primary, standby);
    await withReplicaReads(async (scope) => {
      await client.query(sql`select raise_price(${30})`);
      expect(scope.wrote).toBe(true);
      await client.query(sql`select price from plan`);
    });
    expect(primary.texts).toEqual(['select raise_price($1)', 'select price from plan']);
    expect(replica.texts).toEqual([]);
  });
});

describe('a position asked of a parked replica', () => {
  test('a parked replica is not asked its replay position: a minPosition read goes straight to the primary', async () => {
    const primary = recordingClient();
    const base = recordingClient();
    let replayReads = 0;
    const replica: typeof base = {
      ...base,
      query: () => Promise.reject(new TypeError('connection refused')),
      one: () => {
        // What a black-holed standby costs: the whole connect or statement timeout, per ask.
        replayReads += 1;
        return Promise.reject(new TypeError('connection refused'));
      },
    };
    const clock = fakeClock();
    const client = replicatedClient(primary, replica, { clock, breakerCooldownMs: 1_000 });
    for (let n = 0; n < 3; n += 1) await withReplicaReads(() => client.query(sql`select 1`));
    expect(client.stats.parked).toBe(true);

    for (let n = 0; n < 3; n += 1) {
      // Past the 50 ms sample cache each time, so a cached answer cannot stand in for not asking.
      clock.advance(100);
      await withReplicaReads(() => client.query(sql`select 2`), { minPosition: 0x20n });
    }
    expect(replayReads).toBe(0);
    expect(primary.texts.filter((text) => text === 'select 2').length).toBe(3);

    // Reading the state spent nothing: once the cooldown lapses the position is asked again.
    clock.advance(1_000);
    await withReplicaReads(() => client.query(sql`select 3`), { minPosition: 0x20n });
    expect(replayReads).toBe(1);
  });
});

describe('a position behind, while half-open', () => {
  test('the read goes to the primary and the probe stays unspent for the next caught-up read', async () => {
    const primary = recordingClient();
    let down = true;
    const base = recordingClient().on(/pg_last_wal_replay_lsn/, { rows: [{ lsn: '0/10' }] });
    const replica: typeof base = {
      ...base,
      query: (fragment) =>
        down ? Promise.reject(new TypeError('connection refused')) : base.query(fragment),
    };
    const clock = fakeClock();
    const client = replicatedClient(primary, replica, { clock, breakerCooldownMs: 1_000 });
    for (let n = 0; n < 3; n += 1) await withReplicaReads(() => client.query(sql`select 1`));
    expect(client.stats.parked).toBe(true);
    clock.advance(1_000);
    down = false;

    // Behind: the primary's, and `admit()` was never asked, so the half-open probe is still there.
    await withReplicaReads(() => client.query(sql`select 2`), { minPosition: 0x20n });
    expect(client.stats.replica).toBe(0);
    await withReplicaReads(() => client.query(sql`select 3`));
    expect(client.stats.replica).toBe(1);
    expect(client.stats.parked).toBe(false);
  });
});

describe('copyIn', () => {
  /** A recording client that also takes a copy, counting the copies it was handed. */
  const copying = (client: RecordingClient) => {
    const copies: string[] = [];
    return Object.assign(client, {
      copies,
      async copyIn(target: { readonly text: string }, rows: Iterable<readonly unknown[]>) {
        copies.push(target.text);
        return [...rows].length;
      },
    });
  };

  test('a copy is a write: the primary takes it, even inside withReplicaReads', async () => {
    const primary = copying(recordingClient());
    const replica = copying(recordingClient());
    const client = replicatedClient(primary, replica);
    expect(canCopyIn(client)).toBe(true);
    const target = sql`copy t (a) from stdin`;
    const count = await withReplicaReads(async () => {
      if (!canCopyIn(client)) return expect.unreachable('the primary copies');
      const copied = await client.copyIn(target, [[1], [2]]);
      // Read-your-writes: the scope wrote, so the read after it is the primary's too.
      await client.query(sql`select 1`);
      return copied;
    });
    expect(count).toBe(2);
    expect(primary.copies).toEqual(['copy t (a) from stdin']);
    expect(replica.copies).toEqual([]);
    expect(replica.texts).toEqual([]);
  });

  test('a primary that cannot copy makes a wrapper that cannot either', () => {
    const client = replicatedClient(recordingClient(), copying(recordingClient()));
    expect(canCopyIn(client)).toBe(false);
  });
});
