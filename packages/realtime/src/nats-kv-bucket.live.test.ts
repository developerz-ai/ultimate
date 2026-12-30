// A key lasts as long as it was put for, on a real nats-server: `max_age` ends every message of a
// stream whatever its own `Nats-TTL` says, so a bucket an earlier release made has to be raised.
// The bucket of that release is made by hand here, with a ceiling of 3 s in place of its 60.
//
//   docker compose -f docker/docker-compose.test.yml up -d --wait nats
//   set -a; . docker/test-services.env; set +a

import { afterEach, describe, expect, test } from 'bun:test';
import type { NatsClient, NatsConnect } from './nats-client';
import { jsRequest, kvStream } from './nats-jetstream';
import { openNatsClient } from './nats-lib-client';
import { NatsTransport } from './nats-transport';

const url = Bun.env['TEST_NATS_URL'];
const OLD_CEILING_MS = 3_000;
const HOUR = 60 * 60 * 1_000;

const release: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const step of release.splice(0).reverse()) await step();
});

const direct = async (): Promise<NatsClient> => {
  const client = await openNatsClient({ url: url ?? '' });
  release.push(() => client.close());
  return client;
};

const transport = (bucket: string, presenceBucket: 'dial' | 'first-use'): NatsTransport => {
  const bus = new NatsTransport({ url: url ?? '', bucket, app: 'live', presenceBucket });
  release.push(() => bus.close());
  return bus;
};

/** What a pod of an earlier release asks for: its own config, and it leaves any other alone. */
const oldPodCreates = (client: NatsClient, bucket: string) =>
  jsRequest(client, `$JS.API.STREAM.CREATE.${kvStream(bucket)}`, {
    name: kvStream(bucket),
    subjects: [`$KV.${bucket}.>`],
    max_msgs_per_subject: 1,
    discard: 'new',
    deny_delete: true,
    allow_direct: true,
    allow_rollup_hdrs: true,
    allow_msg_ttl: true,
    max_age: OLD_CEILING_MS * 1_000_000,
    storage: 'file',
    num_replicas: 1,
  });

const oldBucket = async (): Promise<string> => {
  const bucket = `ceiling_${crypto.randomUUID().slice(0, 8)}`;
  const client = await direct();
  release.push(() => jsRequest(client, `$JS.API.STREAM.DELETE.${kvStream(bucket)}`, {}));
  expect((await oldPodCreates(client, bucket)).error).toBeUndefined();
  return bucket;
};

describe.skipIf(url === undefined)(
  'a bucket an earlier release made, on a real nats-server',
  () => {
    test.each(['dial', 'first-use'] as const)(
      'its keys are kept, and one put for six hours outlives the old ceiling (%s)',
      async (presenceBucket) => {
        const bucket = await oldBucket();
        const old = transport(bucket, presenceBucket);
        await old.shared.put('room', 'held', 'x', HOUR);
        const bus = transport(bucket, presenceBucket);
        await bus.shared.put('room', 'long', 'x', 6 * HOUR);

        // real-clock: the server ends a key on its own clock
        await Bun.sleep(OLD_CEILING_MS + 1_500);

        const members = (await bus.shared.entries('room')).map((entry) => entry.member).sort();
        expect(members).toEqual(['held', 'long']);
      },
      20_000,
    );

    test('a key still ends on its own TTL once the ceiling is raised, with no write after it', async () => {
      const bucket = await oldBucket();
      const bus = transport(bucket, 'dial');
      await bus.shared.put('room', 'short', 'x', 1_000);
      const client = await direct();
      const stored = async (): Promise<unknown> => {
        const info = await jsRequest(client, `$JS.API.STREAM.INFO.${kvStream(bucket)}`, {});
        return (info.data['state'] as Record<string, unknown>)['messages'];
      };
      expect(await stored()).toBe(1);

      // real-clock: the server's sweep, not a read-side filter
      for (let poll = 0; poll < 100 && (await stored()) !== 0; poll += 1) await Bun.sleep(100);

      expect(await stored()).toBe(0);
    }, 20_000);

    // The server compares nothing on `STREAM.UPDATE`, so the write that lands last is what stands.
    test('a lower limit written over a higher one by a pod that read before it is put back', async () => {
      const bucket = await oldBucket();
      const client = await direct();
      const limitMs = async (): Promise<number> => {
        const info = await jsRequest(client, `$JS.API.STREAM.INFO.${kvStream(bucket)}`, {});
        return Number((info.data['config'] as Record<string, unknown>)['max_age']) / 1_000_000;
      };
      const looks: (() => void)[] = [];
      const pod = (connect?: NatsConnect): NatsTransport => {
        const scheduler = (fire: () => void) => {
          looks.push(fire);
          return () => void looks.splice(looks.indexOf(fire) >>> 0, 1);
        };
        const extra = connect === undefined ? {} : { connect };
        const bus = new NatsTransport({
          url: url ?? '',
          bucket,
          app: 'live',
          scheduler,
          ...extra,
        });
        release.push(() => bus.close());
        return bus;
      };
      const reached = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      let armed = false;
      const slow = pod(async (options) => {
        const opened = await openNatsClient(options);
        const request: NatsClient['request'] = async (subject, ...rest) => {
          if (armed && subject.includes('STREAM.UPDATE')) {
            armed = false;
            reached.resolve();
            await gate.promise;
          }
          return await opened.request(subject, ...rest);
        };
        return new Proxy(opened, {
          get: (target, key) => {
            if (key === 'request') return request;
            const value: unknown = Reflect.get(target, key, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      });
      await slow.connect();
      const fast = pod();
      await fast.connect();
      armed = true;
      const slowPut = slow.shared.put('room', 'ada', 'x', 36 * HOUR);
      await reached.promise;
      await fast.shared.put('room', 'bob', 'x', 240 * HOUR);
      gate.resolve();
      await slowPut;
      expect(await limitMs()).toBeLessThan(72 * HOUR);

      for (const look of looks.splice(0)) look();
      for (let poll = 0; poll < 100 && (await limitMs()) < 240 * HOUR; poll += 1) {
        // real-clock: a real server answers on its own time
        await Bun.sleep(20);
      }
      expect(await limitMs()).toBeGreaterThan(240 * HOUR);
    }, 20_000);

    test('a pod of each release making the bucket at once leaves it raised, and both work', async () => {
      const bucket = `race_${crypto.randomUUID().slice(0, 8)}`;
      const client = await direct();
      release.push(() => jsRequest(client, `$JS.API.STREAM.DELETE.${kvStream(bucket)}`, {}));
      const pods = [transport(bucket, 'dial'), transport(bucket, 'dial')];

      await Promise.all([...pods.map((pod) => pod.connect()), oldPodCreates(client, bucket)]);

      const info = await jsRequest(client, `$JS.API.STREAM.INFO.${kvStream(bucket)}`, {});
      const config = info.data['config'] as Record<string, unknown>;
      expect(Number(config['max_age'])).toBeGreaterThan(24 * HOUR * 1_000_000);
    });
  },
);
