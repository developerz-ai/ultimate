// The push-subscription suite over the memory store, and the proof it can fail: a store whose save
// hands an endpoint to whoever submits it — one person's notifications delivered to another.

import { describe, expect, test } from 'bun:test';
import type { PushSubscriptionStore } from '@ultimat3/pwa';
import { memoryPushSubscriptionStore } from '@ultimat3/pwa';
import {
  PUSH_SUBSCRIPTION_STORE_CHECKS,
  pushSubscriptionStoreConformance,
} from './push-subscription-conformance';
import { behavesLike } from './shared-examples';
import { testName } from './test-types';

describe(testName('unit', 'the memory push subscription store'), () => {
  behavesLike(pushSubscriptionStoreConformance, () => memoryPushSubscriptionStore());
});

/** Last write wins: the `on conflict do update set actor_id = excluded.actor_id` this replaced. */
const handsOver = (): PushSubscriptionStore => {
  const inner = memoryPushSubscriptionStore();
  return {
    ...inner,
    async save(record) {
      await inner.remove(record.endpoint);
      await inner.save(record);
    },
  };
};

describe(testName('unit', 'a store that hands an endpoint over fails conformance'), () => {
  test('the held-endpoint check catches it, and the memory store passes the same check', async () => {
    const [held] = PUSH_SUBSCRIPTION_STORE_CHECKS;
    if (held === undefined) return expect.unreachable('no push subscription checks');
    await expect(held.run(handsOver())).rejects.toThrow();
    await held.run(memoryPushSubscriptionStore());
  });

  test('every check has a name of its own', () => {
    const names = PUSH_SUBSCRIPTION_STORE_CHECKS.map((each) => each.name);
    expect(new Set(names).size).toBe(names.length);
  });
});
