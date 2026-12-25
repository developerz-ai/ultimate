// The one key component an answer kept for an actor is filed under: who they are, what they were
// granted, and the facts the app resolved for them. A fact no key can name means nothing is shared.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Actor, ActorFactMap } from './actor';
import { anonymousActor, userActor, withFacts, withheldFacts } from './actor';
import {
  ACTOR_FACT_UNRENDERED,
  actorAuthority,
  grantAuthority,
  resetFactWarnings,
} from './actor-authority';
import { resetInstrumentation, subscribe } from './instrument';

/** `ActorFacts` is the app's to declare; this suite declares none, so the map is widened here. */
const withFactsOf = (facts: Readonly<Record<string, unknown>>, id = 'u1'): Actor =>
  userActor({ id, orgId: 'o1', facts: facts as ActorFactMap });

const keyOf = (facts: Readonly<Record<string, unknown>>): string | undefined =>
  actorAuthority(withFactsOf(facts));

let warned: Readonly<Record<string, unknown>>[] = [];
beforeEach(() => {
  resetFactWarnings();
  warned = [];
  subscribe('log.record', ({ payload }) => {
    if (payload.message === ACTOR_FACT_UNRENDERED) warned.push(payload.fields);
  });
});
afterEach(() => resetInstrumentation());

describe('an actor with no facts', () => {
  test('is filed under its identity and grants alone, the key it had before facts were in it', () => {
    const actor = userActor({ id: 'u1', orgId: 'o1', roles: ['b', 'a', 'a'] });
    const plain = JSON.stringify(['user', 'u1', 'o1', ['a', 'b'], [], [], null]);
    expect(actorAuthority(actor)).toBe(plain);
    expect(grantAuthority(actor)).toBe(plain);
    // An unresolved fact is `undefined`, which is what an absent one reads as.
    expect(keyOf({ teamId: undefined })).toBe(keyOf({}));
  });

  test('anonymous is one key', () => {
    expect(actorAuthority(anonymousActor())).toBe(grantAuthority(anonymousActor()));
  });
});

describe('the facts are part of the key', () => {
  test.each([
    ['a string', { teamId: 't1' }, { teamId: 't2' }],
    ['a number and its digits', { seats: 1 }, { seats: '1' }],
    ['a flag', { suspended: true }, { suspended: false }],
    ['a null and an absence', { teamId: null }, {}],
    ['a bigint', { quota: 1n }, { quota: 2n }],
    ['a Date', { until: new Date(1) }, { until: new Date(2) }],
    ['a Set', { friends: new Set(['a']) }, { friends: new Set(['a', 'b']) }],
    ['a Map', { levels: new Map([['a', 1]]) }, { levels: new Map([['a', 2]]) }],
    ['an array’s order', { path: ['a', 'b'] }, { path: ['b', 'a'] }],
    ['a nested row', { member: { id: 'm', role: 'a' } }, { member: { id: 'm', role: 'b' } }],
    ['a Set inside a row', { m: { of: new Set([1]) } }, { m: { of: new Set([2]) } }],
    ['the name of a fact', { team: 'x' }, { guest: 'x' }],
  ])('%s tells two actors apart', (_label, left, right) => {
    expect(keyOf(left)).toBeString();
    expect(keyOf(right)).toBeString();
    expect(keyOf(left)).not.toBe(keyOf(right));
  });

  test('a sealed column of a row — own, not enumerable — is a difference too', () => {
    const row = (secret: string) =>
      Object.defineProperty({ id: 'm' }, 'secret', { value: secret, enumerable: false });
    expect(keyOf({ member: row('a') })).not.toBe(keyOf({ member: row('b') }));
    expect(keyOf({ member: row('a') })).toBe(keyOf({ member: row('a') }));
  });

  test('order does not matter to a Set, a Map or an object', () => {
    expect(keyOf({ friends: new Set(['a', 'b']) })).toBe(keyOf({ friends: new Set(['b', 'a']) }));
    expect(
      keyOf({
        m: new Map([
          ['a', 1],
          ['b', 2],
        ]),
      }),
    ).toBe(
      keyOf({
        m: new Map([
          ['b', 2],
          ['a', 1],
        ]),
      }),
    );
    expect(keyOf({ a: 1, b: { c: 1, d: 2 } })).toBe(keyOf({ b: { d: 2, c: 1 }, a: 1 }));
  });

  test('no value of a fact is readable in it', () => {
    expect(keyOf({ email: 'ada@example.test' })).not.toContain('ada');
  });
});

describe('a fact no key can name', () => {
  class Viewer {
    readonly #plan: string;
    constructor(plan: string) {
      this.#plan = plan;
    }
    get plan(): string {
      return this.#plan;
    }
  }
  const cycle: Record<string, unknown> = {};
  cycle['self'] = cycle;

  test.each([
    ['a class instance', new Viewer('pro')],
    ['a function', () => true],
    ['a symbol', Symbol('x')],
    ['a Promise', Promise.resolve(1)],
    ['a getter', Object.defineProperty({}, 'plan', { get: () => 'pro', enumerable: true })],
    ['a symbol key', { [Symbol('x')]: 1 }],
    ['a subclass of Set', new (class Tags extends Set<string> {})(['a'])],
    ['a cycle', cycle],
    ['one of these, deep', { a: [new Map([['k', new Viewer('pro')]])] }],
  ])('%s answers undefined: the caller keeps nothing', (_label, value) => {
    expect(keyOf({ viewer: value })).toBeUndefined();
  });

  test('is said once per fact, by name and never by value', () => {
    for (let call = 0; call < 3; call += 1)
      keyOf({ teamId: 'secret-team', viewer: new Viewer('p') });
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatchObject({ fact: 'viewer' });
    expect(String(warned[0]?.['fix'])).toStartWith('withFacts(actor, { "viewer": ');
    expect(JSON.stringify(warned[0])).not.toContain('secret-team');
  });

  test('a withheld fact is one, unread and unsaid: nothing where it is resolved would change it', () => {
    const queued = withheldFacts(['teamId'], () =>
      expect.unreachable('a key read a withheld fact'),
    );
    const actor = userActor({ id: 'u1', facts: queued });
    expect(actorAuthority(actor)).toBeUndefined();
    expect(warned).toEqual([]);
    const resolved = withFacts(actor, { teamId: 't1' } as ActorFactMap);
    expect(actorAuthority(resolved)).toBe(
      actorAuthority(userActor({ id: 'u1', facts: { teamId: 't1' } as ActorFactMap })),
    );
  });

  test('one value held twice is not a cycle', () => {
    const shared = { id: 'x' };
    expect(keyOf({ a: shared, b: [shared, shared] })).toBeString();
  });
});
