// A socket whose actor changed, within one tenant: every subscription waits for `authorize` to
// answer for the new actor, and is sent nothing of its window until it has. A policy may refuse the
// list and admit each row of it, so the row gate alone says nothing of who may have the list.

import { beforeEach, describe, expect, test } from 'bun:test';
import { type Actor, ctxOf, systemClock, userActor } from '@ultimat3/core';
import { from, type QueryPolicy, query, resetQueries, t } from '@ultimat3/query';
import { registerQuery } from '@ultimat3/query/loader';
import { RingChangeBuffer } from './change-buffer';
import { formatLsn } from './changefeed';
import type { LiveRow } from './json';
import { liveQueryDefinition } from './live-definition';
import { LiveQueryRegistry } from './live-query';
import { SyncSocket, type WsLike } from './socket';
import { decode, type Frame } from './sync-protocol';
import { timeoutScheduler } from './thundering-herd';
import { turns } from './turns-fixture';

/** Refuses the list to whoever may not list, and any one row to nobody. */
const listers: QueryPolicy = {
  kind: 'allow',
  label: 'order:list',
  permissions: [],
  children: [],
  run: ({ actor, row }) =>
    row !== null || actor?.permissions?.includes('order:list')
      ? { allowed: true }
      : { allowed: false, code: 'X_FORBIDDEN', reason: 'not on the list' },
};
const lister = (id: string): Actor => userActor({ id, orgId: 'o1', permissions: ['order:list'] });
const demoted = (): Actor => userActor({ id: 'ada', orgId: 'o1' });

beforeEach(() => resetQueries());

/** One node, one page on one window of `o1`, and a policy store that answers when it is let to. */
async function world() {
  let table: readonly LiveRow[] = [{ id: 'a' }];
  let position = 1;
  const answers: (() => void)[] = [];
  let judging: Promise<void> | undefined;
  let slow = false;
  let down = false;
  let says: boolean | undefined;
  const target = registerQuery(
    'orders',
    query({
      input: t.object({}),
      policy: listers,
      live: true,
      sql: () =>
        from('orders', async () => [...table])
          .orderBy('id')
          .limit(50),
    }),
  );
  const waiting = new Set<() => void>();
  const registry: LiveQueryRegistry = new LiveQueryRegistry({
    source: new RingChangeBuffer(),
    schedule: (run, ms) => {
      const cancel = timeoutScheduler(() => {
        waiting.delete(run);
        run();
      }, ms);
      waiting.add(run);
      return () => {
        waiting.delete(run);
        cancel();
      };
    },
  });
  const ctx = ctxOf({ role: 'sync', buildId: 'b' });
  const definition = liveQueryDefinition(target, { ctx, lsn: () => registry.lastLsn });
  registry.register({
    ...definition,
    authorize: async (asked) => {
      if (slow) await new Promise<void>((resolve) => answers.push(resolve));
      if (down) void JSON.parse('{');
      if (says !== undefined) {
        return definition.authorize?.({ ...asked, actor: says ? lister('eve') : demoted() });
      }
      await definition.authorize?.(asked);
    },
    visible: async (asked) => {
      await judging;
      return definition.visible(asked);
    },
  });
  // One that anybody may list.
  const notes = query({
    input: t.object({}),
    policy: { ...listers, run: () => ({ allowed: true }) },
    live: true,
    sql: () =>
      from('notes', async () => [{ id: 'n' }])
        .orderBy('id')
        .limit(50),
  });
  registry.register(liveQueryDefinition(registerQuery('notes', notes), { ctx }));
  const frames: Frame[] = [];
  const ws: WsLike = {
    send: (data) => {
      frames.push(decode(data));
      return data.length;
    },
    close: () => undefined,
    subscribe: () => undefined,
    unsubscribe: () => undefined,
    getBufferedAmount: () => 0,
  };
  const socket = new SyncSocket({
    ws,
    id: 's-1',
    clientBuildId: 'b',
    serverBuildId: 'b',
    actor: lister('ada'),
  });
  await registry.subscribe({ socket, name: 'orders', input: {}, sid: 'one' });
  slow = true;
  return {
    registry,
    socket,
    frames,
    /** What the registry has scheduled and has not run yet. */
    waiting,
    /** The oldest question the store was asked, answered; or the newest. */
    answer: async (which: 'oldest' | 'newest' = 'oldest'): Promise<void> => {
      await turns(1);
      (which === 'oldest' ? answers.shift() : answers.pop())?.();
      await turns(2);
    },
    /** Every row waits for its rule until the returned is called; with an error, the rule fails. */
    holdRows: (): ((failed?: TypeError) => void) => {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      judging = promise;
      return (failed) => (failed === undefined ? resolve() : reject(failed));
    },
    /** What the store says from now on, whatever the actor carries. */
    mayList: (is: boolean) => {
      says = is;
    },
    outage: (is: boolean) => {
      down = is;
    },
    become: (actor: Actor): Promise<readonly string[]> => {
      socket.actor = actor;
      return registry.reauthorize(socket);
    },
    write: async (id: string): Promise<void> => {
      position += 1;
      const after = { id };
      table = [...table, after];
      const facts = { txid: String(position), orgId: 'o1', write: null, before: null };
      const at = systemClock.now().getTime();
      await registry.deliver({
        ...facts,
        table: 'orders',
        op: 'insert',
        after,
        lsn: formatLsn(position),
        at,
      });
    },
  };
}
const shown = (frame: Frame | undefined): readonly unknown[] =>
  frame?.type === 'snapshot' ? frame.rows.map((row) => row.id) : [];

describe('until authorize has answered for the actor a socket carries now', () => {
  test('a change goes out to it as no patch', async () => {
    const at = await world();
    const deciding = at.become(demoted());
    await at.write('b');
    expect(at.frames).toEqual([]);
    await at.answer();
    expect(await deciding).toEqual(['one']);
    await at.write('c');
    expect(at.frames.map((frame) => frame.type)).toEqual(['ack']);
  });

  test('nor is a page that is behind sent its window whole', async () => {
    const at = await world();
    const deciding = at.become(demoted());
    at.socket.markDesynced('one');
    expect(await at.registry.repair(at.socket)).toBe(0);
    await at.write('b');
    expect(at.frames).toEqual([]);
    await at.answer();
    expect(await deciding).toEqual(['one']);
    expect(at.frames.map((frame) => frame.type)).toEqual(['ack']);
  });

  test('an answer about an actor it carries no more says nothing of the next one', async () => {
    const at = await world();
    const first = at.become(lister('eve'));
    await turns(1);
    const second = at.become(demoted());
    // The store says yes to eve, who is gone by then.
    await at.answer();
    await first;
    await at.write('b');
    expect(at.frames).toEqual([]);
    await at.answer();
    expect(await second).toEqual(['one']);
    expect(at.frames.map((frame) => frame.type)).toEqual(['ack']);
  });
});

describe('once it has', () => {
  test.each([
    ['another person', () => lister('eve')],
    ['the same one, as a new session reads them', () => lister('ada')],
  ])('the page is sent its window at once, and what comes after: %s', async (_who, actor) => {
    const at = await world();
    const deciding = at.become(actor());
    await at.write('b');
    expect(at.frames).toEqual([]);
    await at.answer();
    expect(await deciding).toEqual([]);
    expect(at.frames.map(shown)).toEqual([['a', 'b']]);
    await at.write('c');
    expect(at.frames.map((frame) => frame.type)).toEqual(['snapshot', 'patch']);
  });

  test.each([
    ['admitted', () => lister('eve')],
    ['refused', demoted],
  ])('an earlier actor %s late takes nothing from the page', async (_answer, earlier) => {
    const at = await world();
    const first = at.become(earlier());
    await turns(1);
    const second = at.become(lister('ada'));
    await at.answer('newest');
    expect(await second).toEqual([]);
    expect(at.frames.map(shown)).toEqual([['a']]);
    await at.answer();
    expect(await first).toEqual([]);
    await turns(2);
    expect(at.registry.subscription(at.socket.id, 'one')).toBeDefined();
    at.frames.length = 0;
    await at.write('b');
    expect(at.frames.map((frame) => frame.type)).toEqual(['patch']);
  });
});

describe('a store that failed has decided nothing', () => {
  /** The page of `actor`, who was asked about while the store was away. */
  const unanswered = async (actor: Actor) => {
    const at = await world();
    at.outage(true);
    const deciding = at.become(actor);
    await at.answer();
    expect(await deciding).toEqual([]);
    expect(at.registry.gateFailures).toBe(1);
    return at;
  };

  test('the page stays and is sent nothing, by whoever moves or repairs its window', async () => {
    const at = await unanswered(lister('eve'));
    await at.write('b');
    await at.registry.repair(at.socket);
    await at.registry.repairMarked();
    expect(at.registry.subscription(at.socket.id, 'one')).toBeDefined();
    expect(at.frames).toEqual([]);
  });

  test.each([
    ['sent its window', lister('eve'), [], 'snapshot'],
    ['refused', demoted(), ['one'], 'ack'],
  ] as const)('until it is asked again: then it is %s', async (_what, actor, dropped, frame) => {
    const at = await unanswered(actor);
    await at.write('b');
    at.outage(false);
    const again = at.become(actor);
    await at.answer();
    expect(await again).toEqual([...dropped]);
    expect(at.frames.map((sent) => sent.type)).toEqual([frame]);
    if (frame === 'snapshot') expect(at.frames.map(shown)).toEqual([['a', 'b']]);
  });

  test('for one it had answered for before, nothing changes', async () => {
    const at = await world();
    at.outage(true);
    const deciding = at.registry.reauthorize(at.socket);
    await at.answer();
    expect(await deciding).toEqual([]);
    await at.write('b');
    expect(at.frames.map((frame) => frame.type)).toEqual(['snapshot', 'patch']);
  });
});

describe('asked twice about one actor, the later question decides', () => {
  /** Two passes for `eve`, the first answered `was` and the second `is`, in the order `late` says. */
  const twice = async (was: boolean, is: boolean, late: 'first' | 'second') => {
    const at = await world();
    const eve = lister('eve');
    const passes = [at.become(eve)];
    await turns(1);
    passes.push(at.become(eve));
    await turns(1);
    for (const which of late === 'first' ? (['newest', 'oldest'] as const) : ['oldest' as const]) {
      at.mayList(which === 'newest' ? is : was);
      await at.answer(which);
    }
    if (late === 'second') {
      at.mayList(is);
      await at.answer();
    }
    const dropped = (await Promise.all(passes)).flat();
    return { at, dropped };
  };

  test('a refusal the first is given late takes nothing from the page', async () => {
    const { at, dropped } = await twice(false, true, 'first');
    expect(dropped).toEqual([]);
    expect(at.registry.subscription(at.socket.id, 'one')).toBeDefined();
    await at.write('b');
    expect(at.frames.map((frame) => frame.type)).toEqual(['snapshot', 'patch']);
  });

  test('nor does it before the second has its answer', async () => {
    const { at, dropped } = await twice(false, true, 'second');
    expect(dropped).toEqual([]);
    expect(at.frames.map((frame) => frame.type)).toEqual(['snapshot']);
  });

  test.each(['first', 'second'] as const)(
    'a yes the first is given gives the page nothing, and the refusal stands (the %s one late)',
    async (late) => {
      const { at, dropped } = await twice(true, false, late);
      expect(dropped).toEqual(['one']);
      await at.write('b');
      expect(at.registry.subscription(at.socket.id, 'one')).toBeUndefined();
      expect(at.frames.map((frame) => frame.type)).toEqual(['ack']);
    },
  );
});

test('a refusal is of the subscription it was asked about, not of the next one of that name', async () => {
  const at = await world();
  const deciding = at.become(demoted());
  await turns(1);
  at.registry.unsubscribe(at.socket.id, 'one');
  const { subscription } = await at.registry.subscribe({
    socket: at.socket,
    name: 'notes',
    input: {},
    sid: 'one',
  });
  await at.answer();
  expect(await deciding).toEqual([]);
  expect(at.registry.subscription(at.socket.id, 'one')).toBe(subscription);
  expect(at.frames).toEqual([]);
});

test.each(['a patch', 'the window whole'])(
  'a rule that fails about %s of a subscription marks nothing of the next one of that name',
  async (what) => {
    const at = await world();
    if (what === 'the window whole') at.socket.markDesynced('one');
    const judged = at.holdRows();
    const delivering = at.write('b');
    await turns(1);
    at.registry.unsubscribe(at.socket.id, 'one');
    await at.registry.subscribe({ socket: at.socket, name: 'notes', input: {}, sid: 'one' });
    const before = at.waiting.size;
    judged(new TypeError('no connection'));
    await delivering;
    expect(at.socket.desynced.has('one')).toBe(false);
    // Nor is a repair scheduled of the window it left.
    expect(at.waiting.size).toBe(before);
    await turns(2);
    expect(at.frames).toEqual([]);
  },
);

test.each(['as a patch', 'as the window whole'])(
  'rows judged for a subscription are not sent %s to the next one of that name',
  async (how) => {
    const at = await world();
    if (how === 'as the window whole') at.socket.markDesynced('one');
    const judged = at.holdRows();
    const delivering = at.write('b');
    await turns(1);
    at.registry.unsubscribe(at.socket.id, 'one');
    await at.registry.subscribe({ socket: at.socket, name: 'notes', input: {}, sid: 'one' });
    judged();
    await delivering;
    await turns(2);
    expect(at.frames).toEqual([]);
    expect(at.socket.desynced.has('one')).toBe(false);
  },
);
