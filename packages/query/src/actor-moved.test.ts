// Whether an actor still holds what it held, for facts that no cache key can name: what is in a list or a
// set counts, wherever it lies, and an object the app cannot be looked into counts as the one it is.

import { describe, expect, test } from 'bun:test';
import type { ActorFactMap } from '@ultimat3/core';
import { userActor, withFacts, withheldFacts } from '@ultimat3/core';
import { heldSince, MAX_FOLLOWED } from './actor-moved';

const actorOf = (facts: object) => userActor({ id: 'me', facts: facts as unknown as ActorFactMap });

type Case = readonly [string, () => readonly [facts: object, change: () => unknown]];

const lists = (): { ids: (number | undefined)[]; none: number[] } => ({ ids: [1, 2], none: [] });
const LEAD = Symbol('lead');

const CASES: readonly Case[] = [
  [
    'a set that lost one',
    () => {
      const friends = new Set(['a', 'b']);
      return [{ friends }, () => friends.delete('b')];
    },
  ],
  [
    'a set as large that holds another',
    () => {
      const friends = new Set(['a']);
      return [{ friends }, () => friends.delete('a') && friends.add('b')];
    },
  ],
  [
    'a map with another value',
    () => {
      const roles = new Map([['x', 1]]);
      return [{ roles }, () => roles.set('x', 2)];
    },
  ],
  [
    'a list one longer',
    () => {
      const { ids } = lists();
      return [{ ids }, () => ids.push(3)];
    },
  ],
  [
    'a list in another order',
    () => {
      const { ids } = lists();
      return [{ ids }, () => ids.reverse()];
    },
  ],
  [
    'a hole filled with nothing',
    () => {
      const ids: undefined[] = new Array(2);
      return [{ ids }, () => ids.fill(undefined)];
    },
  ],
  [
    'a member moved to the next list',
    () => {
      const { ids, none } = lists();
      return [{ ids, none }, () => none.push(ids.pop() ?? 0)];
    },
  ],
  [
    'a date moved',
    () => {
      const at = new Date(0);
      return [{ at }, () => at.setTime(1)];
    },
  ],
  [
    'a name that holds undefined now',
    () => {
      const team: Record<string, unknown> = {};
      return [{ team }, () => Object.assign(team, { lead: undefined })];
    },
  ],
  [
    'a value moved to the object around it',
    () => {
      const lead: { of?: string } = { of: 'a' };
      const team: { lead: object; of?: string } = { lead };
      return [
        { team },
        () => {
          delete lead.of;
          team.of = 'a';
        },
      ];
    },
  ],
  [
    'a value under a symbol',
    () => {
      const team = { [LEAD]: 'a' };
      return [{ team }, () => Object.assign(team, { [LEAD]: 'b' })];
    },
  ],
  [
    'a set on a date',
    () => {
      const friends = new Set(['a']);
      return [{ at: Object.assign(new Date(0), { friends }) }, () => friends.clear()];
    },
  ],
  [
    'a name that is not listed any more',
    () => {
      const friends = { a: true, b: true };
      return [{ friends }, () => Object.defineProperty(friends, 'b', { enumerable: false })];
    },
  ],
  [
    'an item that is not listed any more',
    () => {
      const ids = ['a', 'b'];
      return [{ ids }, () => Object.defineProperty(ids, 1, { enumerable: false })];
    },
  ],
  [
    'a hole that moved',
    () => {
      const ids: string[] = new Array(2);
      ids[0] = 'a';
      return [{ ids }, () => ids.copyWithin(1, 0) && delete ids[0]];
    },
  ],
  [
    'a name put on a list',
    () => {
      const ids = ['a'];
      return [{ ids }, () => Object.assign(ids, { more: true })];
    },
  ],
  [
    'a member its own iterator leaves out',
    () => {
      const friends = new Set(['a', 'b']);
      Object.defineProperty(friends, Symbol.iterator, { value: () => ['a'].values() });
      return [{ friends }, () => friends.delete('b')];
    },
  ],
  [
    'a set on a list whose names come in another order',
    () => {
      const friends = new Set(['a', 'b']);
      const list = Object.assign(['x'], { friends });
      const ids = new Proxy(list, { ownKeys: () => ['friends', '0', 'length'] });
      return [{ ids }, () => friends.delete('b')];
    },
  ],
  [
    'a set on a list under a name that only looks like an index',
    () => {
      const friends = new Set(['a', 'b']);
      return [{ ids: Object.assign(['x', 'y'], { '01': friends }) }, () => friends.delete('b')];
    },
  ],
  [
    'a set on a list under an index past the length a proxy tells',
    () => {
      const friends = new Set(['a', 'b']);
      const own = Reflect.getOwnPropertyDescriptor;
      const ids = new Proxy(['x', friends], {
        get: (list, key) => (key === 'length' ? 0 : Reflect.get(list, key)),
        getOwnPropertyDescriptor: (list, key) =>
          key === 'length' ? { ...own(list, key), value: 1 } : own(list, key),
      });
      return [{ ids }, () => friends.delete('b')];
    },
  ],
  [
    'a set on a list whose length a proxy tells as no number',
    () => {
      const friends = new Set(['a', 'b']);
      const own = Reflect.getOwnPropertyDescriptor;
      const two = Symbol('two');
      const ids = new Proxy(['x', friends], {
        getOwnPropertyDescriptor: (list, key) =>
          key === 'length' ? { ...own(list, key), value: two } : own(list, key),
      });
      return [{ ids }, () => friends.delete('b')];
    },
  ],
  [
    'a set in a map in a list',
    () => {
      const inner = new Set(['a']);
      return [{ deep: [new Map([['x', inner]])] }, () => inner.add('b')];
    },
  ],
];

describe('what an actor held', () => {
  test.each(CASES)('is another with %s', (_what, make) => {
    const [facts, change] = make();
    const same = heldSince(actorOf({ ...facts, can: () => true }));
    expect(same()).toBe(true);
    change();
    expect(same()).toBe(false);
  });

  test('is the same while an instance or a function changes inside itself', () => {
    class Service {
      asked = 0;
    }
    const facts = { service: new Service(), can: Object.assign(() => true, { asked: 0 }) };
    const same = heldSince(actorOf(facts));
    facts.service.asked += 1;
    facts.can.asked += 1;
    expect(same()).toBe(true);
  });

  test('is listed without running what the app wrote, round a loop, and past what throws', () => {
    const loop: { self?: unknown; ids: number[] } = { ids: [1] };
    loop.self = loop;
    // Revoked, it throws at whatever is asked of it.
    const { proxy: closed, revoke } = Proxy.revocable({}, {});
    revoke();
    let asked = 0;
    const withheld = withheldFacts(['secret'], () => {
      asked += 1;
      return expect.unreachable('a fact was read');
    });
    const actor = withFacts(actorOf({ loop, closed }), withheld);
    const same = heldSince(actor);
    expect(same()).toBe(true);
    loop.ids.push(2);
    expect(same()).toBe(false);
    expect(asked).toBe(0);
  });

  test('is no longer said to be the same past what is followed', () => {
    const most = heldSince(actorOf({ ids: new Array(MAX_FOLLOWED - 100) }));
    expect(most()).toBe(true);
    expect(heldSince(actorOf({ ids: new Array(MAX_FOLLOWED) }))()).toBe(false);
  });

  test('is listed at any depth', () => {
    let deep: unknown[] = [];
    const bottom = deep;
    for (let at = 0; at < 50_000; at += 1) deep = [deep];
    const same = heldSince(actorOf({ deep, can: () => true }));
    expect(same()).toBe(true);
    bottom.push('new');
    expect(same()).toBe(false);
  });
});
