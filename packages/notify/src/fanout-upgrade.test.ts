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
const claimedBefore = async (recipient: string | null, channel: string) => {
  const claim = { notifier: 'weekly', key: 'week:52', recipient, channel };
  const at = new Date(START - DEFAULT_DELIVERY_RECLAIM_MS - 1);
  const answer = await ledger.claim(claim, at);
  if (answer.outcome !== 'owned') return expect.unreachable('the first claim of it');
  return () => ledger.settle(claim, 'sent', at, answer.claimId);
};

/** A provider that takes a key once, as the ones that dedupe do. */
const provider = () => {
  const keys: string[] = [];
  const texts = new Set<string>();
  const transport: SmsTransport = {
    name: 'dedupes',
    send: ({ to, idempotencyKey }) => {
      keys.push(idempotencyKey);
      texts.add(idempotencyKey);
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

  test('an SMS the provider took before its worker died is known to it on the retry', async () => {
    const { channel, texts } = provider();
    texts.add(smsIdempotencyKey('weekly', 'week:52', 'sms', 'ana'));
    await claimedBefore('ana', 'sms');
    const parked = await parkedBefore('org-b');
    expect(await parked.finish(weekly(channel), payloadOf('org-b'))).toMatchObject({
      delivered: 1,
    });
    expect([...texts]).toEqual([smsIdempotencyKey('weekly', 'week:52', 'sms', 'ana')]);
  });

  test('and so is a digest', async () => {
    const { channel, keys } = provider();
    const parked = await parkedBefore('org-b');
    await parked.finish(weekly(channel, '15m'), payloadOf('org-b'));
    expect(keys).toEqual([smsIdempotencyKey('weekly', 'week:52', 'sms', 'ana')]);
  });

  test('two such runs of two orgs are two messages to the provider', async () => {
    const { channel, texts } = provider();
    const handle = weekly(channel);
    for (const orgId of ['org-a', 'org-b']) {
      const parked = await parkedBefore(orgId);
      await parked.finish(handle, payloadOf(orgId));
    }
    expect(texts.size).toBe(2);
  });

  test('a run of this release names its org to the provider', async () => {
    const { channel, keys } = provider();
    await runOf('org-b').finish(weekly(channel), payloadOf('org-b'));
    expect(keys).toEqual([smsIdempotencyKey('weekly', 'week:52', 'sms', 'ana', 'org-b')]);
  });
});
