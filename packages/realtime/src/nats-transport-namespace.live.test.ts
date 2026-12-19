// Two apps on ONE real nats-server and account, as a shared cluster runs them: neither app's nodes
// hear the other's change feed, cache invalidations or presence — the production defect was app A's
// sync node receiving app B's run-log rows on `x.change.>`. The fake bus proves the same shape
// (`nats-transport-namespace.test.ts`); this proves the server routes it so.
//
// Skips unless TEST_NATS_URL names a JetStream server (`docker/test-services.env`).

import { afterAll, describe, expect, test } from 'bun:test';
import { NatsTransport } from './nats-transport';
import { CHANGE_SUBJECT_ALL } from './replicator-subject';

const url = Bun.env['TEST_NATS_URL'];
const BUCKET = 'xlive_ns';
/** `CACHE_INVALIDATE_SUBJECT` in `@ultimat3/cli` — spelled here: realtime may not import upward. */
const CACHE_PROBE_SUBJECT = 'x.cache.invalidate';

const opened: NatsTransport[] = [];
afterAll(async () => {
  for (const transport of opened) await transport.close();
});

/** A node of `app`, with the rollout bridge as the default leaves it: on. */
const node = async (app: string): Promise<NatsTransport> => {
  const transport = new NatsTransport({ url: url ?? '', bucket: BUCKET, app });
  opened.push(transport);
  await transport.connect();
  return transport;
};

const waitFor = async (done: () => boolean, polls = 40): Promise<void> => {
  // real-clock: a real nats-server answers on its own time, not this process's
  for (let poll = 0; poll < polls && !done(); poll += 1) await Bun.sleep(25);
};

describe.skipIf(url === undefined)('two apps on one nats-server', () => {
  test('the change feed and the cache bus: each app hears its own, once, and never the other', async () => {
    const run = crypto.randomUUID().slice(0, 8);
    const one = await node(`one-${run}`);
    const two = await node(`two-${run}`);
    const heardByOne: string[] = [];
    const heardByTwo: string[] = [];
    for (const [transport, into] of [
      [one, heardByOne],
      [two, heardByTwo],
    ] as const) {
      await transport.subscribe(CHANGE_SUBJECT_ALL, (payload, subject) =>
        into.push(`${subject}=${payload}`),
      );
      await transport.subscribe(CACHE_PROBE_SUBJECT, (payload, subject) =>
        into.push(`${subject}=${payload}`),
      );
    }

    await one.publish(`x.change.runs.org-${run}`, '{"secret":"one"}');
    await two.publish(CACHE_PROBE_SUBJECT, '{"tags":["two"]}');
    await waitFor(() => heardByOne.length >= 1 && heardByTwo.length >= 1);
    // Past the first delivery: a leak or a duplicate would land in the same few milliseconds.
    // real-clock: a real nats-server delivers on its own time
    await Bun.sleep(150);

    expect(heardByOne).toEqual([`x.change.runs.org-${run}={"secret":"one"}`]);
    expect(heardByTwo).toEqual([`${CACHE_PROBE_SUBJECT}={"tags":["two"]}`]);
  });

  test('presence: one room name in one bucket lists each app its own members', async () => {
    const run = crypto.randomUUID().slice(0, 8);
    const one = await node(`one-${run}`);
    const two = await node(`two-${run}`);
    const room = `presence.room.${run}`;
    await one.shared.put(room, 'alice', '{}', 30_000);
    await two.shared.put(room, 'bob', '{}', 30_000);

    expect((await one.shared.entries(room)).map((entry) => entry.member)).toEqual(['alice']);
    expect((await two.shared.entries(room)).map((entry) => entry.member)).toEqual(['bob']);
    await one.shared.drop(room, 'alice');
    await two.shared.drop(room, 'bob');
  });
});
