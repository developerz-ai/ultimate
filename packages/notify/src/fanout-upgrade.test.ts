// A run that 33.4 began and this release goes on with: its `open` step names no org, and neither does
// what an attempt of it told the ledger or an SMS provider.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { userActor } from '@ultimat3/core';
import { memoryStepStore, resetJobs } from '@ultimat3/jobs';
import { t } from '@ultimat3/schema';
import { installNotifyStores, resetNotifyStores } from './adapter';
import type { BulkNotifyChannel, NotifyChannel } from './channel';
import { bulkChannel, deliveryChannel } from './channel';
import { memoryDigestStore } from './digest';
import type { DeliveryLedger } from './ledger';
import { DEFAULT_DELIVERY_RECLAIM_MS, memoryDeliveryLedger } from './ledger';
import { notifier } from './notifier';
import { driver, START } from './notify-fixture';
import { smsChannel, smsIdempotencyKey } from './sms-channel';
import type { SmsTransport } from './sms-transport';

type Week = { orgId: string; week: string };

let ledger: DeliveryLedger;

beforeEach(() => {
  resetJobs();
  ledger = memoryDeliveryLedger();
  installNotifyStores({ ledger, digest: memoryDigestStore() });
});
afterEach(() => {
  resetNotifyStores();
  resetJobs();
});

const weekly = (channel: NotifyChannel<Week> | BulkNotifyChannel<Week>, window?: '15m') =>
  notifier<Week>({
    name: 'weekly',
    input: t.object({ orgId: t.string, week: t.string }),
    tenant: ({ orgId }) => orgId,
    key: ({ week }) => `week:${week}`,
    deliver: [{ channel, ...(window === undefined ? {} : { digest: { window } }) }],
  } as Parameters<typeof notifier<Week>>[0]);

const recipients = [{ id: 'ana', to: '+4915112345678' }];
const payloadOf = (orgId: string) => ({ params: { orgId, week: '52' }, recipients });
const runOf = (orgId: string, runId = orgId, store = memoryStepStore()) =>
  driver<Week>({ runId, store, actor: userActor({ id: 'worker', orgId }) });

/** The run of `orgId` as 33.4 left it: past `open`, and at none of its deliveries. */
const parkedBefore = async (orgId: string) => {
  const store = memoryStepStore();
  await store.put({
    ...{ status: 'completed', startedAt: 1, completedAt: 1, attempts: 1 },
    ...{ runId: `old-${orgId}`, name: 'open', output: { at: START, recipients } },
  });
  return runOf(orgId, `old-${orgId}`, store);
};

/** 33.4's claim, which names no org; `sent`, or left behind by a worker that died in the send. */
const claimedBefore = async (
  recipient: string | null,
  channel: string,
  { key = 'week:52', at = new Date(START - DEFAULT_DELIVERY_RECLAIM_MS - 1) } = {},
) => {
  const claim = { notifier: 'weekly', key, recipient, channel };
  const answer = await ledger.claim(claim, at);
  if (answer.outcome !== 'owned') return expect.unreachable('a claim that is free to take');
  return () => ledger.settle(claim, 'sent', at, answer.claimId);
};

const ORGLESS = smsIdempotencyKey('weekly', 'week:52', 'sms', 'ana');

/** A provider that takes a key once, as the ones that dedupe do. `lost`: its answers that never arrive. */
const provider = ({ lost = 0 } = {}) => {
  const keys: string[] = [];
  const texts = new Set<string>();
  const transport: SmsTransport = {
    name: 'dedupes',
    send: ({ to, idempotencyKey }) => {
      keys.push(idempotencyKey);
      texts.add(idempotencyKey);
      if (keys.length <= lost) return Promise.reject(new Error('the connection closed'));
      return Promise.resolve({ transport: 'dedupes', id: idempotencyKey, to, idempotencyKey });
    },
  };
  const channel = smsChannel<Week>({
    ...{ transport, message: () => ({ key: 'sms.week' }), translate: () => String },
  });
  return { transport, channel, keys, texts };
};

describe('unit · a run the release before began', () => {
  for (const arity of ['one', 'many'] as const) {
    const told: string[] = [];
    const channel = () =>
      arity === 'one'
        ? deliveryChannel<Week>('email', ({ event }) => void told.push(event.params.orgId))
        : bulkChannel<Week>('slack', ({ event }) => void told.push(event.params.orgId));

    test(`it tells its audience after another org has been told, ${arity}`, async () => {
      told.length = 0;
      const handle = weekly(channel());
      const parked = await parkedBefore('org-b');
      await runOf('org-a').finish(handle, payloadOf('org-a'));
      expect(await parked.finish(handle, payloadOf('org-b'))).toMatchObject({ delivered: 1 });
      expect(told).toEqual(['org-a', 'org-b']);
    });

    test(`what it sent before the upgrade is not sent again, ${arity}`, async () => {
      told.length = 0;
      const handle = weekly(channel());
      const sent =
        arity === 'one' ? await claimedBefore('ana', 'email') : await claimedBefore(null, 'slack');
      expect(await sent()).toBe(true);
      const parked = await parkedBefore('org-b');
      expect(await parked.finish(handle, payloadOf('org-b'))).toMatchObject({ replayed: 1 });
      expect(told).toEqual([]);
    });
  }

  test('an SMS the provider took before its worker died is known to it on every retry', async () => {
    const { channel, keys, texts } = provider({ lost: 1 });
    texts.add(ORGLESS);
    await claimedBefore('ana', 'sms');
    const parked = await parkedBefore('org-b');
    const handle = weekly(channel);
    await expect(parked.once(handle, payloadOf('org-b'))).rejects.toThrow('X_NOTIFY');
    expect(await parked.finish(handle, payloadOf('org-b'))).toMatchObject({ delivered: 1 });
    expect(keys).toEqual([ORGLESS, ORGLESS]);
    expect(texts.size).toBe(1);
  });

  test('and so is a digest', async () => {
    const { channel, texts } = provider();
    const parked = await parkedBefore('org-b');
    const handle = weekly(channel, '15m');
    await parked.once(handle, payloadOf('org-b'));
    // 33.4 closed the window and died in the send, the provider having taken it.
    const closes = START + 900_000;
    texts.add(ORGLESS);
    await claimedBefore('ana', 'sms', {
      key: `digest:weekly:${String(closes)}`,
      at: new Date(closes),
    });
    parked.clock.set(closes + DEFAULT_DELIVERY_RECLAIM_MS + 1);
    expect(await parked.finish(handle, payloadOf('org-b'))).toMatchObject({ delivered: 1 });
    expect([...texts]).toEqual([ORGLESS]);
  });

  // 33.4 named a digest by the newest event its gates left. Muted since, that name is gone.
  test('its digest goes out again when the event it was named by is muted before the retry', async () => {
    const { channel, keys } = provider({ lost: 1 });
    const muted = new Set<string>();
    installNotifyStores({
      ledger,
      digest: memoryDigestStore(),
      preferences: {
        allowsMany: ({ recipients: people, event }) =>
          muted.has(event.key) ? [] : people.map(({ id }) => id),
      },
    });
    const handle = weekly(channel, '15m');
    const parked = await parkedBefore('org-b');
    await parked.once(handle, payloadOf('org-b'));
    const later = { params: { orgId: 'org-b', week: '53' }, recipients };
    await runOf('org-b', 'joined').once(handle, later);
    await expect(parked.once(handle, payloadOf('org-b'))).rejects.toThrow('X_NOTIFY');
    muted.add('week:53');
    await parked.finish(handle, payloadOf('org-b'));
    expect(keys).toEqual([smsIdempotencyKey('weekly', 'week:53', 'sms', 'ana'), ORGLESS]);
  });

  test('a run of this release is not taken for one 33.4 left behind', async () => {
    const { channel, keys, texts } = provider();
    texts.add(ORGLESS);
    await claimedBefore('ana', 'sms');
    await runOf('org-b').finish(weekly(channel), payloadOf('org-b'));
    expect(keys).toHaveLength(1);
    expect(texts.size).toBe(2);
  });
});
