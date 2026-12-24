// `grow` against a real Postgres: a transaction pinned on the pool being replaced commits on it, the
// larger pool then holds more pins at once than the old `max` allowed, and nothing asked for in the
// turn of the grow is refused, late or delivered twice. Skips unless
// `TEST_DATABASE_URL` is set, like `client.live.test.ts`.

import { describe, expect, test } from 'bun:test';
import { postgresClient } from './client';
import { sql } from './sql';

const url = Bun.env['TEST_DATABASE_URL'];

describe.skipIf(url === undefined)('live · postgres · a worker pool grown at start', () => {
  test('a pin held across grow finishes on the old pool; the new one holds 4 pins where 2 fit', async () => {
    const client = postgresClient({
      url,
      role: 'worker',
      profile: { max: 2, acquireTimeoutMs: 2_000 },
    });
    // Every pin taken is released whatever fails, so a broken assertion cannot leave close()
    // waiting on it until the drain deadline.
    const taken: { release(): void }[] = [];
    try {
      const held = await client.reserve();
      taken.push(held);
      await held.execute(sql`begin`);
      expect(client.grow(4)).toBe(true);
      // The old pool drains: the pinned transaction is still answered, and commits.
      expect(await held.one<{ n: number }>(sql`select 1::int as n`)).toEqual({ n: 1 });
      await held.execute(sql`commit`);
      taken.pop()?.release();

      const reserved = await Promise.allSettled([1, 2, 3, 4].map(() => client.reserve()));
      const pins = reserved.flatMap((one) => (one.status === 'fulfilled' ? [one.value] : []));
      taken.push(...pins);
      expect(pins).toHaveLength(4);
      const answers = await Promise.all(
        pins.map((pin) => pin.one<{ n: number }>(sql`select 2::int as n`)),
      );
      expect(answers).toEqual([{ n: 2 }, { n: 2 }, { n: 2 }, { n: 2 }]);
    } finally {
      for (const pin of taken) pin.release();
      await client.close();
    }
  });

  const worker = (max: number) =>
    postgresClient({ url, role: 'worker', profile: { max, acquireTimeoutMs: 2_000 } });

  test('statements and pins asked for in the turn of the grow are answered, cold and warm', async () => {
    for (const warm of [false, true]) {
      const client = worker(4);
      try {
        if (warm) await client.ping();
        const asked = [1, 2, 3].map((n) => client.one<{ n: number }>(sql`select ${n}::int as n`));
        const pinned = client.reserve();
        expect(client.grow(8)).toBe(true);
        expect(await Promise.all(asked)).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
        using pin = await pinned;
        expect(await pin.one<{ n: number }>(sql`select 4::int as n`)).toEqual({ n: 4 });
      } finally {
        await client.close();
      }
    }
  });

  test('close() waits for a statement still running on the replaced pool', async () => {
    const client = worker(2);
    await client.ping();
    const settled: string[] = [];
    const running = client.query(sql`select pg_sleep(0.3)`).then(() => settled.push('statement'));
    client.grow(4);
    await client.close();
    settled.push('close');
    await running;
    expect(settled).toEqual(['statement', 'close']);
  });

  test('a LISTEN moves over once: one delivery per NOTIFY while the replaced pool still works', async () => {
    const client = worker(2);
    const channel = `x_grow_${crypto.randomUUID().replaceAll('-', '')}`;
    const got: string[] = [];
    const settled = Promise.withResolvers<void>();
    const last = Promise.withResolvers<void>();
    // Told three times: subscribed, moving, and established on the larger pool.
    const moved = Promise.withResolvers<void>();
    let told = 0;
    const pin = await client.reserve();
    try {
      await client.listen(
        channel,
        (payload) => {
          got.push(payload);
          if (payload === 'settle') settled.resolve();
          if (payload === 'c') last.resolve();
        },
        () => {
          told += 1;
          if (told === 3) moved.resolve();
        },
      );
      client.grow(4);
      await moved.promise;
      // The old session's UNLISTEN is one round trip behind the cue: the first payload may race it.
      await client.execute(sql`select pg_notify(${channel}, 'settle')`);
      await settled.promise;
      // real-clock: a second delivery would come from another server session, and no event says it will not
      await Bun.sleep(50);
      got.length = 0;
      for (const n of ['a', 'b', 'c'])
        await client.execute(sql`select pg_notify(${channel}, ${n})`);
      await last.promise;
      // real-clock: as above, the duplicate this test is about has no event for its absence
      await Bun.sleep(50);
      expect(got).toEqual(['a', 'b', 'c']);
    } finally {
      pin.release();
      await client.close();
    }
  }, 10_000);
});
