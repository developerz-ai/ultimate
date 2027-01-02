// How often a presence write asks the server what its stream's `max_age` is, and how soon an edit of it
// is obeyed. Against the in-memory broker, on the one frozen clock that it and the set share.

import { describe, expect, spyOn, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { FakeNatsBroker } from './nats-fake';
import { ensureKvBucket, jsCall } from './nats-jetstream';
import { NatsKvSet } from './nats-kv';
import { STREAM_ANSWER_MS } from './nats-recent';

const BUCKET = 'x-test';

async function harness() {
  const clock = frozenClock(1_700_000_000_000);
  const broker = new FakeNatsBroker({ clock });
  const client = broker.client();
  await ensureKvBucket(client, BUCKET, 90_000);
  const set = new NatsKvSet({
    ...{ client: async () => client, bucket: BUCKET, clock },
    namespace: () => 'app',
  });
  return { set, broker, client, tick: (ms: number) => clock.advance(ms) };
}

// 1,000 presence writes a second were 1,000 `STREAM.INFO`, and half of what they cost the server.
describe('the stream age behind a write', () => {
  const info = '$JS.API.STREAM.INFO.KV_x-test';
  const key = 'presence.room';
  const aged = async () => {
    const at = await harness();
    const { config } = await jsCall(at.client, info, {});
    const update = (maxAgeMs: number) =>
      jsCall(at.client, '$JS.API.STREAM.UPDATE.KV_x-test', {
        ...(config as Record<string, unknown>),
        max_age: maxAgeMs * 1_000_000,
      });
    const requests = spyOn(at.client, 'request');
    const asks = () => requests.mock.calls.filter(([subject]) => subject === info).length;
    return { ...at, update, asks };
  };

  test('is asked once a second, by however many writes at once', async () => {
    const { set, tick, asks } = await aged();
    const write = (member: string) => set.put(key, member, 'here', 90_000);
    await Promise.all(Array.from({ length: 50 }, (_, index) => write(`m${String(index)}`)));
    expect(asks()).toBe(1);
    tick(STREAM_ANSWER_MS - 1);
    expect(await set.touch(key, 'm0', 90_000)).toBe(true);
    expect(asks()).toBe(1);
    tick(1);
    await write('m1');
    expect(asks()).toBe(2);
  });

  test('lowered under a writer, refuses it within that second', async () => {
    const { set, tick, update } = await aged();
    await set.put(key, 'ada', 'here', 90_000);
    await update(60_000);
    tick(STREAM_ANSWER_MS);
    await expect(set.put(key, 'ada', 'here', 90_000)).rejects.toMatchObject({
      code: 'X_TRANSPORT_PROTOCOL',
    });
  });

  test('raised after a refusal, takes the next write: none is refused by an old answer', async () => {
    const { set, update } = await aged();
    await expect(set.put(key, 'ada', 'here', 120_000)).rejects.toMatchObject({
      code: 'X_TRANSPORT_PROTOCOL',
    });
    await update(120_000);
    await set.put(key, 'ada', 'here', 120_000);
    expect(await set.entries(key)).toHaveLength(1);
  });

  // Each of them turned the old answer down, and each asked for itself.
  test('turned down by many writes at once, is asked for once more, and not once by each', async () => {
    const { set, update, asks } = await aged();
    await set.put(key, 'ada', 'here', 90_000);
    const many = (ttlMs: number) =>
      Promise.allSettled(
        Array.from({ length: 50 }, (_, index) => set.put(key, `m${String(index)}`, 'here', ttlMs)),
      );
    const outcomes = async (ttlMs: number) =>
      new Set((await many(ttlMs)).map(({ status }) => status));
    expect(await outcomes(120_000)).toEqual(new Set(['rejected']));
    expect(asks()).toBe(2);
    await update(120_000);
    expect(await outcomes(120_000)).toEqual(new Set(['fulfilled']));
    expect(asks()).toBe(3);
  });

  test('that did not come is asked for again by the next write', async () => {
    const { set, broker, asks } = await aged();
    broker.fail('$JS.API.STREAM.INFO', 1);
    const write = () => set.put(key, 'ada', 'here', 90_000);
    await expect(write()).rejects.toMatchObject({ code: 'X_TRANSPORT_UNAVAILABLE' });
    await write();
    expect(asks()).toBe(2);
  });
});
