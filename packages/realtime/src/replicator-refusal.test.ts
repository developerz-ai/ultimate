// The class, and not one case of it: whatever the bus will not take, the change behind it goes out.
// A row refused on every run held back every tenant's changes while the slot kept their WAL.

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { logger } from '@ultimat3/core';
import type { ChangeEvent } from './changefeed';
import { TransportPayloadError, TransportUnavailableError } from './errors';
import { InProcessTransport } from './fanout';
import { changeFeedReplicator } from './replicator';
import { parseEnvelope, SeqGapDetector } from './replicator-envelope';
import { fitEnvelope, forgetOversized } from './replicator-fit';
import { forgetRefused } from './replicator-refusal';
import { change, gatedFeed, manual, stubLock, turns } from './replicator-rig-fixture';
import { parseTail } from './replicator-tail';

type Refuse = (subject: string, payload: string) => Error | undefined;
const SECRET = 'do-not-log-me';

let error: ReturnType<typeof spyOn<typeof logger, 'error'>>;
beforeEach(() => {
  forgetRefused();
  forgetOversized();
  error = spyOn(logger, 'error').mockImplementation(() => undefined);
});
afterEach(() => error.mockRestore());

/** A replicator on a bus that refuses what `refuse` says, and what a node makes of the rest. */
async function replicating(refuse: Refuse, subjectOf?: (change: ChangeEvent) => string) {
  const bus = new InProcessTransport();
  const real = bus.publish.bind(bus);
  const heard: string[] = [];
  const gaps = new SeqGapDetector();
  let holes = 0;
  await bus.subscribe('x.change.>', (payload) => {
    const tail = parseTail(payload);
    if (tail !== null && gaps.heard(tail)) holes += 1;
    const envelope = parseEnvelope(payload);
    if (envelope === null) return;
    if (gaps.observe(envelope)) holes += 1;
    heard.push(`${envelope.change.lsn}${envelope.change.oversized === true ? ' bare' : ''}`);
  });
  bus.publish = (subject, payload) => {
    const refusal = refuse(subject, payload);
    return refusal === undefined ? real(subject, payload) : Promise.reject(refusal);
  };
  const [feed, lock, timers] = [gatedFeed(), stubLock(), manual()];
  const replicator = changeFeedReplicator({
    feed,
    lock,
    transport: bus,
    schedule: timers.schedule,
    backoff: { base: 100, max: 10_000, factor: 2, jitter: 'none' },
    ...(subjectOf === undefined ? {} : { subjectOf }),
  });
  await replicator.start();
  /** The slot sends an unconfirmed change again on each run, until one of them carries it. */
  const offer = async (sent: ChangeEvent, runs: number): Promise<void> => {
    for (let run = 0; run < runs; run += 1) {
      await feed.deliver(sent);
      await turns();
      if (!feed.pumping) timers.fire();
      await turns();
    }
  };
  return { feed, lock, timers, replicator, heard, offer, holes: () => holes };
}

const poison = {
  ...change(5),
  after: { id: 'p5', body: SECRET },
  orgId: 'acme',
} as ChangeEvent;
const at = (position: number): string => change(position).lsn;
const skips = () => error.mock.calls.filter(([event]) => event === 'realtime.change_skipped');

describe('a change the bus will not take', () => {
  test('refused with and without its row, it is passed over, and the next one goes out', async () => {
    const { offer, heard, holes, replicator } = await replicating((_subject, payload) =>
      payload.includes(at(5)) ? new TypeError('no') : undefined,
    );
    await offer(change(4), 1);
    await offer(poison, 3);
    // The nodes are told now: a quiet app may write nothing after it for an hour.
    expect([heard, holes(), replicator.lastLsn()]).toEqual([[at(4)], 1, at(5)]);
    await offer(change(6), 1);
    expect([heard, holes()]).toEqual([[at(4), at(6)], 1]);
    expect(replicator.running).toBe(true);
    expect(replicator.stats()).toMatchObject({ published: 2, skipped: 1, failure: null });
    expect(replicator.lastLsn()).toBe(at(6));
  });

  test('one loud line for the table names it and the size, and no value of the row', async () => {
    const { offer } = await replicating((_subject, payload) =>
      payload.includes('"posts"') ? new TypeError(`no ${SECRET}`) : undefined,
    );
    for (const lsn of [5, 6, 7]) await offer({ ...poison, lsn: at(lsn) }, 3);
    expect(skips()).toHaveLength(1);
    expect(skips()[0]?.[1]).toMatchObject({ table: 'posts', bytes: expect.any(Number) });
    expect(JSON.stringify(skips())).not.toContain(SECRET);
    expect(JSON.stringify(skips())).not.toContain('acme');
  });

  test('a subject of the app’s own the bus refuses: it goes out on the framework’s', async () => {
    const { offer, heard, holes } = await replicating(
      (subject) => (subject.length > 100 ? new TypeError('too long') : undefined),
      ({ orgId }) => `x.change.mine.${orgId}`,
    );
    const long = { ...change(5), orgId: 'a'.repeat(4_000) };
    await offer(long, 3);
    await offer(change(6), 1);
    expect([heard, holes()]).toEqual([[`${at(5)} bare`, at(6)], 0]);
  });

  test('a row no JSON can say is no different: its table and place go out', async () => {
    const { offer, heard } = await replicating(() => undefined);
    const loop: Record<string, unknown> = { id: 'p5' };
    loop['self'] = loop;
    await offer({ ...change(5), after: loop } as unknown as ChangeEvent, 3);
    await offer(change(6), 1);
    expect(heard).toEqual([`${at(5)} bare`, at(6)]);
  });

  test('a bus that is away has refused nothing: the change waits for it, and goes out whole', async () => {
    let away = true;
    const { offer, heard, timers, feed } = await replicating(() =>
      away ? new TransportUnavailableError({ transport: 'nats', reason: 'down' }) : undefined,
    );
    for (let run = 0; run < 6; run += 1) {
      const delivered = feed.deliver(poison);
      for (let blip = 0; blip < 4; blip += 1) {
        await turns();
        timers.fire();
      }
      await delivered;
      await turns();
      timers.fire();
      await turns();
    }
    expect([heard, skips()]).toEqual([[], []]);
    away = false;
    await offer(poison, 1);
    expect(heard).toEqual([at(5)]);
  });

  test('a bus that takes nothing can tell nobody, so nothing is passed over until it does', async () => {
    let deaf = true;
    const { offer, heard, holes, replicator } = await replicating(() =>
      deaf ? new TypeError('no') : undefined,
    );
    await offer(poison, 6);
    expect([skips(), heard, replicator.running]).toEqual([[], [], false]);
    expect(replicator.stats().failure).toContain(at(5));
    deaf = false;
    await offer(poison, 1);
    await offer(change(6), 1);
    expect([heard, holes()]).toEqual([[`${at(5)} bare`, at(6)], 0]);
    expect(replicator.running).toBe(true);
  });

  test('a run that ended under the last offer has not been answered: it is offered again', async () => {
    let refusals = 0;
    let lose = (): void => undefined;
    const { offer, heard, holes, lock, timers } = await replicating((_subject, payload) => {
      if (!payload.includes(at(5)) || refusals === 3) return undefined;
      refusals += 1;
      if (refusals === 3) lose();
      return new TypeError('no');
    });
    lose = () => lock.lose('the session died');
    await offer(poison, 3);
    timers.fire();
    await turns();
    // Nor is a word said by a run that is over: another replicator may be speaking by now.
    expect([skips(), holes()]).toEqual([[], 0]);
    await offer(poison, 1);
    expect(heard).toEqual([`${at(5)} bare`]);
  });

  test('runs that end under a publish say nothing about the change: it goes out whole', async () => {
    let losing = 4;
    const lose: { now: () => void } = { now: () => undefined };
    const { offer, heard, lock } = await replicating((_subject, payload) => {
      if (!payload.includes(at(5)) || losing === 0) return undefined;
      losing -= 1;
      lose.now();
      return new TypeError('the connection went with the run');
    });
    lose.now = () => lock.lose('the session died');
    await offer(poison, 5);
    expect([heard, skips()]).toEqual([[at(5)], []]);
  });
});

describe('a tenant id that is a text', () => {
  const stamp = { seq: 2, producer: 'p' };
  const long = (orgId: string): ChangeEvent => ({ ...change(5), orgId });

  test('that alone is over the limit: the frame fits, and names no tenant', () => {
    const text = fitEnvelope(long('t'.repeat(5_000)), stamp, 1_000);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(1_000);
    expect(parseEnvelope(text)?.change).toMatchObject({ orgId: null, oversized: true });
  });

  test('that fits is carried whole, on the envelope a node reads it from', () => {
    const orgId = 't'.repeat(3_900);
    const read = parseEnvelope(fitEnvelope(long(orgId), stamp, 1_048_576))?.change;
    expect([read?.orgId === orgId, read?.oversized]).toEqual([true, undefined]);
  });

  test('over a bus that names its limit only by refusing: bare, then the next one', async () => {
    const { offer, heard } = await replicating((subject, payload) =>
      payload.length > 1_000
        ? new TransportPayloadError({ transport: 'nats', subject, bytes: payload.length, limit: 1 })
        : undefined,
    );
    await offer(long('t'.repeat(5_000)), 3);
    await offer(change(6), 1);
    expect(heard).toEqual([`${at(5)} bare`, at(6)]);
  });
});
