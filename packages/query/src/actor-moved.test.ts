// Whether an actor still holds what it held, for facts that no cache key can name: what is in a list or a
// set counts, wherever it lies, and an object the app cannot be looked into counts as the one it is.

import { describe, expect, test } from 'bun:test';
import type { ActorFactMap } from '@ultimat3/core';
import { userActor, withFacts, withheldFacts } from '@ultimat3/core';
import { heldSince } from './actor-moved';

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
    const withheld = withheldFacts(['secret'], () => expect.unreachable('a fact was read'));
    const actor = withFacts(actorOf({ loop, closed }), withheld);
    const same = heldSince(actor);
    expect(same()).toBe(true);
    loop.ids.push(2);
    expect(same()).toBe(false);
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
