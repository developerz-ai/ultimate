// The expiry scenarios against the Redis driver and a real server, under a frozen clock: this
// proves `REDIS_CLAIM`'s expiry arm. Skips unless `TEST_REDIS_URL`.

import { afterAll, describe, expect, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { driverExpiryScenarios } from './driver-expiry-fixture';
import { redisJobDriver } from './driver-redis';

const url = Bun.env['TEST_REDIS_URL'] ?? '';
const clock = frozenClock('2026-11-12T00:00:00.000Z');
const client = url === '' ? undefined : new Bun.RedisClient(url);
let runs = 0;
const prefixes: string[] = [];

describe.skipIf(url === '')('when expiry buries a row, on the redis driver', () => {
  // `KEYS` over the namespaces this run owns, in a teardown only — never a path the driver takes.
  afterAll(async () => {
    if (client === undefined) return;
    for (const prefix of prefixes) {
      const found: unknown = await client.send('KEYS', [`{${prefix}}:*`]);
      for (const key of Array.isArray(found) ? found : []) await client.send('DEL', [String(key)]);
    }
    client.close();
  });

  driverExpiryScenarios('redis', {
    driver() {
      runs += 1;
      const prefix = `xlive-expiry-${crypto.randomUUID()}-${runs}`;
      prefixes.push(prefix);
      return Promise.resolve(
        redisJobDriver({ prefix, clock, ...(client === undefined ? {} : { client }) }),
      );
    },
    now: () => Promise.resolve(clock.now().getTime()),
    elapse: (_driver, ms) => {
      clock.advance(ms);
      return Promise.resolve();
    },
  });

  // The Redis half of `driver-pg-expiry.job.test.ts`'s case: a hash an older script handed back.
  test('redis: a row an older worker handed back is claimed when its run has a step, expired when not', async () => {
    if (client === undefined) return expect.unreachable('the suite skips without a server');
    const prefix = `xlive-expiry-${crypto.randomUUID()}-old`;
    prefixes.push(prefix);
    const driver = redisJobDriver({ prefix, clock, client });
    const row = async (key: string) => {
      const made = await driver.enqueue({
        name: 'expiry.job',
        queue: 'expiry',
        input: {},
        idempotencyKey: key,
        maxAttempts: 3,
        expiresAt: 1,
      });
      await client.send('HSET', [`{${prefix}}:job:${made.id}`, 'claim', '1']);
      return made;
    };
    const charged = await row('charged');
    const shed = await row('shed');
    const at = clock.now().getTime();
    await driver.steps.put({
      runId: charged.runId,
      name: 'charge',
      status: 'completed',
      startedAt: at,
      completedAt: at,
      attempts: 1,
    });
    const buried: string[] = [];
    const taken = await driver.claim({
      queues: ['expiry'],
      limit: 10,
      visibilityTimeoutMs: 30_000,
      workerId: 'w-expiry',
      onExhausted: (rows) => buried.push(...rows.map((each) => each.id)),
    });
    expect(taken.map((each) => [each.id, each.steps?.map((step) => step.name)])).toEqual([
      [charged.id, ['charge']],
    ]);
    expect(buried).toEqual([shed.id]);
  });

  test('redis: the steps of a run a replace retired expire with the ended rows', async () => {
    if (client === undefined) return expect.unreachable('the suite skips without a server');
    const prefix = `xlive-expiry-${crypto.randomUUID()}-ttl`;
    prefixes.push(prefix);
    const driver = redisJobDriver({ prefix, clock, client, deadTtlMs: 60_000 });
    const base = { name: 'expiry.job', queue: 'expiry', idempotencyKey: 'edited', maxAttempts: 3 };
    const first = await driver.enqueue({ ...base, input: { v: 1 } });
    const [held] = await driver.claim({
      queues: ['expiry'],
      limit: 1,
      visibilityTimeoutMs: 30_000,
      workerId: 'w-expiry',
    });
    if (held === undefined) return expect.unreachable('the fresh row was claimable');
    await driver.steps.put({
      runId: first.runId,
      name: 'load',
      status: 'completed',
      startedAt: 1,
      attempts: 1,
    });
    const by = { workerId: 'w-expiry', claim: held.claim };
    await driver.nack(first.id, { ...by, delayMs: 60_000, error: 'boom' });
    const steps = `{${prefix}}:steps:${first.runId}`;
    expect(await client.send('PTTL', [steps])).toBe(-1);
    await driver.enqueue({ ...base, input: { v: 2 }, onConflict: 'replace' });
    const ttl = Number(await client.send('PTTL', [steps]));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60_000);
  });
});
