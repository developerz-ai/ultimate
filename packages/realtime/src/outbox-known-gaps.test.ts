// The ways a write is still saved twice, or lost without a word, that wiki/Known-Gaps.md names, as
// they behave today. Closing one turns its test red: delete the test and the row together.

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { pageHarness, resetPage } from './hooks-fixture';
import type { LocalStore } from './local-store-idb';
import { dropped, HOUR_MS, note, outboxWorld, type World } from './outbox-world-fixture';
import { useMutation } from './use-mutation';

describe('a queued write whose answer was lost', () => {
  let world: World;
  beforeEach(() => {
    world = outboxWorld();
  });
  afterEach(() => {
    world.restore();
    for (const key of ['ultimate.client', 'ultimate.outbox-locks']) {
      Reflect.deleteProperty(globalThis, Symbol.for(key));
    }
  });

  test('known gap: an action that is not idempotent runs again when it is asked about', async () => {
    const { outbox } = await world.tab();
    await outbox.enqueue(note('n1'));
    // It keeps no key, so every POST is a new write.
    world.answer = (key) => {
      world.saved.push(key);
      return dropped();
    };
    await outbox.replay();
    await outbox.replay();
    expect(world.saved).toEqual(['n1', 'n1']);
  });

  test('known gap: on a full disk only the tab that sent it knows, so another one sends it again a day later', async () => {
    const { local } = world;
    let full = false;
    const filling: LocalStore = {
      kind: local.kind,
      rows: (scope) => local.rows(scope),
      write: (scope, puts, deletes) => local.write(scope, puts, deletes),
      queue: (scope) => local.queue(scope),
      writeQueue: (scope, change) =>
        full && change.puts.length > 0
          ? Promise.reject(new DOMException('full', 'QuotaExceededError'))
          : local.writeQueue(scope, change),
      wipe: (scope) => local.wipe(scope),
      wipeOthers: (keep) => local.wipeOthers(keep),
    };
    const sender = await world.tab({ local: filling });
    await sender.outbox.enqueue(note('n1'));
    full = true;
    world.answer = (_key, commit) => {
      commit();
      return dropped();
    };
    await sender.outbox.replay().catch(() => undefined);
    sender.close();
    world.asleep(25 * HOUR_MS);
    const other = await world.tab();
    await other.outbox.replay();
    expect(world.saved).toEqual(['n1', 'n1']);
  });

  test('known gap: a clock set back by more than two hours meanwhile makes the day look young', async () => {
    const { outbox } = await world.tab();
    await outbox.enqueue(note('n1'));
    world.answer = (_key, commit) => {
      commit();
      return dropped();
    };
    await outbox.replay();
    world.asleep(24.5 * HOUR_MS);
    const wrong = await world.tab({ now: () => world.now - 3 * HOUR_MS });
    await wrong.outbox.replay();
    expect(world.saved).toEqual(['n1', 'n1']);
  });
});

test('known gap: an online write a proxy answers with its own JSON 200 resolves as if it were saved', async () => {
  pageHarness();
  const fetching = spyOn(globalThis, 'fetch').mockImplementation((async () =>
    Response.json({ status: 'maintenance' })) as unknown as typeof fetch);
  try {
    expect(await useMutation({ name: 'addNote' })({ text: 'milk' })).toEqual({
      status: 'maintenance',
    });
  } finally {
    fetching.mockRestore();
    resetPage();
    Reflect.deleteProperty(globalThis, Symbol.for('ultimate.client'));
  }
});
