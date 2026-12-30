// A key lasts as long as it was put for, on a real nats-server: `max_age` ends every message of a
// stream whatever its own `Nats-TTL` says, so a bucket an earlier release made has to be raised.
// The bucket of that release is made by hand here, with a ceiling of 3 s in place of its 60.
//
//   docker compose -f docker/docker-compose.test.yml up -d --wait nats
//   set -a; . docker/test-services.env; set +a

import { afterEach, describe, expect, test } from 'bun:test';
import { systemClock } from '@ultimat3/core';
import { busNamespace } from './bus-subject';
import type { NatsClient, NatsConnect } from './nats-client';
import { jsRequest, kvStream } from './nats-jetstream';
import { NatsKvSet } from './nats-kv';
import { openNatsClient } from './nats-lib-client';
import { NatsTransport } from './nats-transport';

const url = Bun.env['TEST_NATS_URL'];
const OLD_CEILING_MS = 3_000;
const HOUR = 60 * 60 * 1_000;

/** `CREATE` for a name that is there with another config. */
const NAME_TAKEN = 10_058;
const clock = systemClock;
/** What `transport` below scopes its keys by. */
const namespace = (): string => busNamespace('live');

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

/** A pod whose first `call` waits, on its way to the server, until the test lets it go. */
const heldAt = (call: string, bucket: string) => {
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const connect: NatsConnect = async (options) => {
    const opened = await openNatsClient(options);
    const request: NatsClient['request'] = async (subject, ...rest) => {
      if (subject.includes(call)) {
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
  };
  const bus = new NatsTransport({ url: url ?? '', bucket, app: 'live', connect });
  release.push(() => bus.close());
  return { bus, reached: reached.promise, open: () => gate.resolve() };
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

const limitMs = async (client: NatsClient, bucket: string): Promise<number> => {
  const info = await jsRequest(client, `$JS.API.STREAM.INFO.${kvStream(bucket)}`, {});
  return Number((info.data['config'] as Record<string, unknown>)['max_age']) / 1_000_000;
};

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
        // There before anything raised the limit, as a pod of that release leaves it.
        const client = await direct();
        const old = new NatsKvSet({ client: async () => client, bucket, namespace, clock });
        await old.put('room', 'held', 'x', HOUR);
        expect(await limitMs(client, bucket)).toBe(OLD_CEILING_MS);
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
    test('two pods that raise it at once leave room for the longer key, though its pod is gone', async () => {
      const bucket = await oldBucket();
      const client = await direct();
      const { bus: slow, reached, open } = heldAt('STREAM.UPDATE', bucket);
      const slowPut = slow.shared.put('room', 'ada', 'x', 36 * HOUR);
      await reached;
      const fast = transport(bucket, 'dial');
      await fast.shared.put('room', 'bob', 'x', 240 * HOUR);
      await fast.close();
      open();
      await slowPut;
      expect(await limitMs(client, bucket)).toBeGreaterThan(240 * HOUR);
    }, 20_000);

    // What the wiki says of it. Nothing in the call can refuse this: the day a server compares, this
    // test is what says that the raise can be made safe.
    test('an edit that lands between the read and the write of a raise is undone by it', async () => {
      const bucket = await oldBucket();
      const client = await direct();
      const config = async (): Promise<Record<string, unknown>> => {
        const info = await jsRequest(client, `$JS.API.STREAM.INFO.${kvStream(bucket)}`, {});
        return info.data['config'] as Record<string, unknown>;
      };
      const { bus: pod, reached, open } = heldAt('STREAM.UPDATE', bucket);
      const dialed = pod.connect();
      await reached;
      const edit = { ...(await config()), max_bytes: 5_000_000 };
      await jsRequest(client, `$JS.API.STREAM.UPDATE.${kvStream(bucket)}`, edit);
      expect((await config())['max_bytes']).toBe(5_000_000);
      open();
      await dialed;
      expect((await config())['max_bytes']).toBe(-1);

      // Made once more it stays: there is nothing left to raise.
      await jsRequest(client, `$JS.API.STREAM.UPDATE.${kvStream(bucket)}`, {
        ...(await config()),
        max_bytes: 5_000_000,
      });
      await transport(bucket, 'dial').shared.put('room', 'ada', 'x', 240 * HOUR);
      expect((await config())['max_bytes']).toBe(5_000_000);
    }, 20_000);

    // Both found no bucket, so both ask for one: the server makes the first and refuses the second.
    test.each(['earlier', 'new'] as const)(
      'a pod of each release making it at once, the %s one first: raised, and both work',
      async (first) => {
        const bucket = `race_${crypto.randomUUID().slice(0, 8)}`;
        const client = await direct();
        release.push(() => jsRequest(client, `$JS.API.STREAM.DELETE.${kvStream(bucket)}`, {}));
        const { bus: pod, reached, open } = heldAt('STREAM.CREATE', bucket);
        const dialed = pod.connect();
        await reached;
        if (first === 'new') {
          open();
          await dialed;
        }
        const { error } = await oldPodCreates(client, bucket);
        open();
        await dialed;

        // Refused, that pod's dial fails; the next one finds the bucket there and leaves it alone.
        expect(error?.errCode).toBe(first === 'new' ? NAME_TAKEN : undefined);
        const old = new NatsKvSet({ client: async () => client, bucket, namespace, clock });
        await old.put('room', 'old', 'x', HOUR);
        await pod.shared.put('room', 'new', 'x', HOUR);
        for (const seen of [old, pod.shared]) {
          const names = (await seen.entries('room')).map((entry) => entry.member).sort();
          expect(names).toEqual(['new', 'old']);
        }
        expect(await limitMs(client, bucket)).toBeGreaterThan(24 * HOUR);
      },
    );
  },
);
