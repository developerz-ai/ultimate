// An occurrence fired twice, over a real Redis, whose jobs and watermark no statement can move
// together (`scheduler-refire-fixture.ts`). Skips unless `TEST_REDIS_URL` is set.

import { afterAll, describe, expect, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { redisJobDriver } from './driver-redis';
import { refireScenarios } from './scheduler-refire-fixture';

const url = Bun.env['TEST_REDIS_URL'] ?? '';

describe.skipIf(url === '')('live · redis · an occurrence fired twice', () => {
  // A skipped `describe` still runs its body, and an empty URL is a throw.
  const client = new Bun.RedisClient(url === '' ? undefined : url);
  const suite = `xlive-refire-${crypto.randomUUID()}`;
  let opened = 0;

  // `KEYS` over the namespaces this suite owns, in a teardown only: never a path a driver takes.
  afterAll(async () => {
    const found: unknown = await client.send('KEYS', [`{${suite}-*`]);
    for (const key of Array.isArray(found) ? found : []) await client.send('DEL', [String(key)]);
    client.close();
  });

  refireScenarios('redis', () => {
    opened += 1;
    return redisJobDriver({ client, prefix: `${suite}-${opened}` });
  });

  test('redis: a place orders rows of one instant and moves none of them: due when it is, not sooner, not later', async () => {
    const at = Date.parse('2026-01-01T00:00:00.000Z');
    const clock = frozenClock(at - 1);
    const driver = redisJobDriver({ client, prefix: `${suite}-place`, clock });
    const ask = { queue: 'default', input: null, maxAttempts: 1, runAt: at };
    const places = [1_023, 0, 512, 1_024, 5_000];
    for (const place of places) {
      await driver.enqueue({ ...ask, name: `at-${place}`, idempotencyKey: `${place}`, place });
    }
    const claimed = async () => {
      const how = { queues: ['default'], limit: 9, visibilityTimeoutMs: 1_000, workerId: 'w' };
      const rows = await driver.claim(how);
      expect(rows.every((row) => row.runAt === at)).toBe(true);
      return rows.map((row) => row.name);
    };
    expect(await claimed()).toEqual([]);
    expect(await driver.stats()).toMatchObject([{ ready: 0, delayed: 5 }]);
    clock.advance(1);
    expect(await driver.stats()).toMatchObject([{ ready: 3, delayed: 2, oldestReadyMs: 0 }]);
    expect(await claimed()).toEqual(['at-0', 'at-512', 'at-1023']);
    // A thousand places later is a millisecond later.
    clock.advance(4);
    expect(await claimed()).toEqual(['at-1024', 'at-5000']);
  });

  test('redis: a place that is no number is refused before anything is queued', async () => {
    const driver = redisJobDriver({ client, prefix: `${suite}-nan` });
    const ask = { name: 'n', queue: 'default', input: null, idempotencyKey: 'k', maxAttempts: 1 };
    const refused = await driver.enqueue({ ...ask, place: Number.NaN }).catch((e: unknown) => e);
    expect(refused).toMatchObject({ code: 'X_INVARIANT' });
    expect(await driver.stats()).toEqual([]);
  });
});
