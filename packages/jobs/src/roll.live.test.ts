// The roll scenarios on Redis: this build's driver, and 33.1.4's own scripts as the old worker's, over
// the real server. Opt-in (`.live.`).

import { afterAll, describe } from 'bun:test';
import { redisJobDriver } from './driver-redis';
import { OLD_REDIS_ACK, OLD_REDIS_CLAIM, OLD_REDIS_NACK } from './released-redis-fixture';
import { type OldWorker, rollScenarios } from './roll-fixture';

const url = Bun.env['TEST_REDIS_URL'] ?? '';
const HOUR = '3600000';

describe.skipIf(url === '')('a roll beside 33.1.4 workers, on Redis', () => {
  // A skipped `describe` still runs its body, and an empty URL is a throw.
  const client = new Bun.RedisClient(url === '' ? undefined : url);
  const suite = `xlive-roll-${crypto.randomUUID()}`;
  let opened = 0;

  // `KEYS` over the namespaces this suite owns, in a teardown only: never a path a driver takes.
  afterAll(async () => {
    const found: unknown = await client.send('KEYS', [`{${suite}-*`]);
    for (const key of Array.isArray(found) ? found : []) await client.send('DEL', [String(key)]);
    client.close();
  });

  rollScenarios('redis', {
    open() {
      opened += 1;
      const prefix = `${suite}-${opened}`;
      const ns = `{${prefix}}`;
      const run = (script: string, args: readonly (string | number)[]): Promise<unknown> =>
        client.send('EVAL', [script, '1', `${ns}:queues`, ns, ...args.map(String)]);
      const field = async (id: string, name: string): Promise<string> =>
        String(await client.send('HGET', [`${ns}:job:${id}`, name]));
      const old: OldWorker = {
        async claim(visibilityTimeoutMs = 30_000) {
          const args = ['', 10, visibilityTimeoutMs, 'old', '0', HOUR, 0, 0, 'default'];
          const reply = (await run(OLD_REDIS_CLAIM, args)) as [string, string[]][];
          return reply
            .filter(([kind]) => kind === 'c')
            .map(([, flat]) => ({
              id: flat[flat.indexOf('id') + 1] ?? '',
              claim: Number(flat[flat.indexOf('claim') + 1]),
            }));
        },
        ack: async (id, claim) =>
          Number(await run(OLD_REDIS_ACK, [id, 'old', claim, '', HOUR, '0', ''])) === 1,
        // A row this suite claimed as the new worker is ended by the old one under that name.
        dead: async (id, claim) =>
          Number(
            await run(OLD_REDIS_NACK, [
              ...[id, await field(id, 'claimedBy'), claim, '', 'dead', 0, '1', '1', 'down', ''],
              ...['0', HOUR],
            ]),
          ) === 1,
      };
      return Promise.resolve({ driver: redisJobDriver({ prefix, client }), old });
    },
  });
});
