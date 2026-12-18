// `grow` against a real Postgres: a transaction pinned on the pool being replaced commits on it,
// and the larger pool then holds more pins at once than the old `max` allowed. Skips unless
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
    try {
      const held = await client.reserve();
      await held.execute(sql`begin`);
      expect(client.grow(4)).toBe(true);
      // The old pool drains: the pinned transaction is still answered, and commits.
      expect(await held.one<{ n: number }>(sql`select 1::int as n`)).toEqual({ n: 1 });
      await held.execute(sql`commit`);
      held.release();

      const pins = await Promise.all([1, 2, 3, 4].map(() => client.reserve()));
      const answers = await Promise.all(
        pins.map((pin) => pin.one<{ n: number }>(sql`select 2::int as n`)),
      );
      expect(answers).toEqual([{ n: 2 }, { n: 2 }, { n: 2 }, { n: 2 }]);
      for (const pin of pins) pin.release();
    } finally {
      await client.close();
    }
  });
});
