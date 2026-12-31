// A run that 33.4 began and this release goes on with: neither its `open` step nor what an attempt of it
// told the ledger names an org.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { userActor } from '@ultimat3/core';
import { memoryStepStore, resetJobs } from '@ultimat3/jobs';
import { t } from '@ultimat3/schema';
import { installNotifyStores, resetNotifyStores } from './adapter';
import type { BulkNotifyChannel, NotifyChannel } from './channel';
import { bulkChannel, deliveryChannel } from './channel';
import { memoryDigestStore } from './digest';
import type { DeliveryLedger } from './ledger';
import { memoryDeliveryLedger } from './ledger';
import { notifier } from './notifier';
import { driver, START } from './notify-fixture';
import { smsChannel } from './sms-channel';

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
    key: ({ week }) => week,
    deliver: [{ channel, ...(window === undefined ? {} : { digest: { window } }) }],
  } as Parameters<typeof notifier<Week>>[0]);

const recipients = [{ id: 'ana', to: '+4915112345678' }];
const payloadOf = (orgId: string, week = 'week:52') => ({ params: { orgId, week }, recipients });
const runOf = (orgId: string, runId = orgId, store = memoryStepStore()) =>
  driver<Week>({ runId, store, actor: userActor({ id: 'worker', orgId }) });

/** A run of `orgId` as 33.4 left it: its audience resolved, and nothing sent. */
const parkedBefore = async (orgId: string) => {
  const store = memoryStepStore();
  await store.put({
    ...{ status: 'completed', startedAt: 1, completedAt: 1, attempts: 1 },
    ...{ runId: `old-${orgId}`, name: 'open', output: { at: START, recipients } },
  });
  return runOf(orgId, `old-${orgId}`, store);
};

/** The keys an SMS provider was handed. `lost`: the answers of its first sends that never arrive. */
const provider = ({ lost = 0 } = {}) => {
  const keys: string[] = [];
  const channel = smsChannel<Week>({
    ...{ message: () => ({ key: 'sms.week' }), translate: () => String },
    transport: {
      name: 'dedupes',
      send: ({ to, idempotencyKey }) =>
        keys.push(idempotencyKey) <= lost
          ? Promise.reject(new Error('the connection closed'))
          : Promise.resolve({ transport: 'dedupes', id: idempotencyKey, to, idempotencyKey }),
    },
  });
  return { channel, keys };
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
      const place =
        arity === 'one'
          ? { recipient: 'ana', channel: 'email' }
          : { recipient: null, channel: 'slack' };
      const claim = { notifier: 'weekly', key: 'week:52', ...place };
      const answer = await ledger.claim(claim, new Date(START));
      if (answer.outcome !== 'owned') return expect.unreachable('a claim that is free to take');
      await ledger.settle(claim, 'sent', new Date(START), answer.claimId);
      const parked = await parkedBefore('org-b');
      expect(await parked.finish(weekly(channel()), payloadOf('org-b'))).toMatchObject({
        replayed: 1,
      });
      expect(told).toEqual([]);
    });
  }

  test('its digest is one text to the provider, though the newest event is muted before the retry', async () => {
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
    await runOf('org-b', 'joined').once(handle, payloadOf('org-b', 'week:53'));
    await expect(parked.once(handle, payloadOf('org-b'))).rejects.toThrow('X_NOTIFY');
    muted.add('week:53');
    await parked.finish(handle, payloadOf('org-b'));
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(1);
  });

  test('its event key may spell the key of another org, and the provider is handed two', async () => {
    const { channel, keys } = provider();
    const handle = weekly(channel);
    const parked = await parkedBefore('org-a');
    await parked.finish(handle, payloadOf('org-a', '["week:52","org-b"]'));
    await runOf('org-b').finish(handle, payloadOf('org-b'));
    expect(new Set(keys).size).toBe(2);
  });
});
