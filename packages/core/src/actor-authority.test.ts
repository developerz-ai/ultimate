// The one key component an answer kept for an actor is filed under: who they are, what they were
// granted, and the facts the app resolved for them. A fact no key can name means nothing is shared.

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { Actor, ActorFactMap } from './actor';
import { anonymousActor, userActor, withFacts, withheldFacts } from './actor';
import {
  ACTOR_FACT_UNRENDERED,
  actorAuthority,
  grantAuthority,
  MAX_RENDERED_FACTS,
  resetFactWarnings,
} from './actor-authority';
import { resetInstrumentation, subscribe } from './instrument';

/** `ActorFacts` is the app's to declare; this suite declares none, so the map is widened here. */
const withFactsOf = (facts: Readonly<Record<string, unknown>>, id = 'u1'): Actor =>
  userActor({ id, orgId: 'o1', facts: facts as ActorFactMap });

/** A list of `length` holes, with `item` put at `at`. */
const hole = (length: number, item?: string, at?: number): unknown[] =>
  Object.assign([], at === undefined ? { length } : { length, [at]: item });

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
  });

  test.each([
    ['the sign-in session', { sessionId: 's1' }, { sessionId: 's2' }],
    ['a session and none', { sessionId: 's1' }, {}],
    ['the saved language', { locale: 'en' }, { locale: 'ro' }],
    ['the saved zone', { tz: 'UTC' }, { tz: 'Europe/Bucharest' }],
    ['a language and a zone spelled alike', { locale: 'x' }, { tz: 'x' }],
  ])('%s tells two actors apart, with facts or without', (_label, left, right) => {
    for (const facts of [{}, { teamId: 't1' } as ActorFactMap]) {
      const key = (own: object) => actorAuthority(userActor({ id: 'u1', facts, ...own }));
      expect(key(left)).toBeString();
      expect(key(left)).toBe(key({ ...left }));
      expect(key(left)).not.toBe(key(right));
    }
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
    ['a fact that is undefined and none', { teamId: undefined }, {}],
    ['a fact that is undefined and a null', { teamId: undefined }, { teamId: null }],
    ['a bigint', { quota: 1n }, { quota: 2n }],
    ['a Date', { until: new Date(1) }, { until: new Date(2) }],
    ['a Set', { friends: new Set(['a']) }, { friends: new Set(['a', 'b']) }],
    ['a Map', { levels: new Map([['a', 1]]) }, { levels: new Map([['a', 2]]) }],
    ['an array’s order', { path: ['a', 'b'] }, { path: ['b', 'a'] }],
    ['a nested row', { member: { id: 'm', role: 'a' } }, { member: { id: 'm', role: 'b' } }],
    ['a Set inside a row', { m: { of: new Set([1]) } }, { m: { of: new Set([2]) } }],
    ['the name of a fact', { team: 'x' }, { guest: 'x' }],
    // `Object.hasOwn` tells each of these pairs apart, so a rule or a prompt can.
    ['a hole and an undefined item', { path: hole(1) }, { path: [undefined] }],
    ['where the hole is', { path: hole(2, 'a', 0) }, { path: hole(2, 'a', 1) }],
    ['a key holding undefined', { row: { flag: undefined } }, { row: {} }],
    ['a hole and the word', { path: hole(1) }, { path: ['hole'] }],
    // Whatever a rule can read off a value: its first entry, its keys in order, what it inherits.
    [
      'the first of a Set',
      { teams: new Set(['red', 'blue']) },
      { teams: new Set(['blue', 'red']) },
    ],
    [
      'the first of a Map',
      {
        teams: new Map([
          ['red', 1],
          ['blue', 1],
        ]),
      },
      {
        teams: new Map([
          ['blue', 1],
          ['red', 1],
        ]),
      },
    ],
    ['the first key of an object', { row: { a: 1, b: 2 } }, { row: { b: 2, a: 1 } }],
    ['an object that inherits nothing', { row: {} }, { row: Object.create(null) }],
    [
      'a key that is hidden',
      { row: { a: 1 } },
      { row: Object.defineProperty({}, 'a', { value: 1, enumerable: false }) },
    ],
    [
      'an item that is hidden',
      { path: ['a'] },
      { path: Object.defineProperty(['a'], 0, { enumerable: false }) },
    ],
    ['a row that is frozen', { row: { a: 1 } }, { row: Object.freeze({ a: 1 }) }],
    ['a row that is sealed', { row: Object.seal({ a: 1 }) }, { row: Object.freeze({ a: 1 }) }],
    [
      'a list whose length is fixed',
      { path: [] },
      { path: Object.defineProperty([], 'length', { writable: false }) },
    ],
    ['a list nothing can be added to', { path: [] }, { path: Object.preventExtensions([]) }],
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

  test('the order the facts themselves are held in is one: a rule may read the first', () => {
    expect(keyOf({ a: 1, b: { c: 1 } })).toBe(keyOf({ a: 1, b: { c: 1 } }));
    expect(keyOf({ a: 1, b: { c: 1 } })).not.toBe(keyOf({ b: { c: 1 }, a: 1 }));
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
    ['an array with a property of its own', Object.assign(['a'], { total: 9 })],
    ['a Set with one', Object.assign(new Set(['a']), { total: 9 })],
    ['a Map with one', Object.assign(new Map([['a', 1]]), { total: 9 })],
    ['a Date with one', Object.assign(new Date(0), { zone: 'UTC' })],
    ['an array item read by a getter', Object.defineProperty([], 0, { get: () => 'pro' })],
    // It has the prototype of a Set and no items to give.
    ['a value that throws when it is read', new Proxy(new Set(['a']), {})],
    ['one of these in a list', [new Proxy(new Map(), {})]],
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

  test('a fact under a symbol is one: a rule reads it, and no key says it is there', () => {
    const TIER = Symbol('tier');
    const holding = (tier: string, more = {}) => withFactsOf({ ...more, [TIER]: tier } as never);
    // It crosses to the next actor, so two of them can differ in it alone.
    const next = withFacts(holding('pro'), { teamId: 't1' } as ActorFactMap);
    expect((next.facts as Readonly<Record<symbol, unknown>>)[TIER]).toBe('pro');
    for (const actor of [holding('pro'), holding('free'), holding('pro', { teamId: 't1' }), next]) {
      expect(actorAuthority(actor)).toBeUndefined();
    }
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatchObject({ fact: 'Symbol(tier)' });
    expect(String(warned[0]?.['cause'])).toContain('is declared under a symbol');
    expect(String(warned[0]?.['fix'])).toStartWith('withFacts(actor, { "tier": ');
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

  test('a fact that renders to a huge text is given up on, not written out', () => {
    const long = 'x'.repeat(MAX_RENDERED_FACTS / 4);
    expect(keyOf({ notes: [long, long, long, long] })).toBeUndefined();
    expect(keyOf({ list: hole(4_000_000_000) })).toBeUndefined();
    // Over all facts together, since one key is made of them.
    expect(keyOf({ a: [long, long], b: [long, long] })).toBeUndefined();
    expect(warned.map((fields) => fields['fact'])).toEqual(['notes', 'list', 'b']);
    expect(String(warned[0]?.['cause'])).toContain(String(MAX_RENDERED_FACTS));
    // The names are in it as well, and a line about one does not print it whole.
    expect(keyOf({ ['n'.repeat(MAX_RENDERED_FACTS)]: true })).toBeUndefined();
    expect(warned).toHaveLength(4);
    expect(JSON.stringify(warned[3]).length).toBeLessThan(1_500);
    expect(keyOf({ ['n'.repeat(MAX_RENDERED_FACTS / 2)]: true })).toBeString();
  });

  test('two facts whose names begin alike are two, however little of a name a line prints', () => {
    const name = (end: string) => `${'n'.repeat(100)}${end}`;
    for (const end of ['a', 'b', 'a']) keyOf({ [name(end)]: () => true });
    expect(warned).toHaveLength(2);
  });

  test('a text over the bound is refused by its length, on every lookup, and never written out', () => {
    const long = 'n'.repeat(MAX_RENDERED_FACTS + 1);
    const written = spyOn(JSON, 'stringify');
    const keys = [{ [long]: true }, { row: { [long]: true } }, { note: long }].map(keyOf);
    const texts = written.mock.calls.map(([value]) => value as unknown);
    written.mockRestore();
    expect(keys).toEqual([undefined, undefined, undefined]);
    // Not `toContain`: a failure would print a megabyte.
    expect(texts.includes(long)).toBe(false);
  });

  /** `leaf` wrapped `levels` times. */
  const wrapped = (levels: number, leaf: unknown, wrap: (inner: unknown) => unknown): unknown => {
    let value = leaf;
    for (let level = 0; level < levels; level += 1) value = wrap(value);
    return value;
  };

  test.each([
    ['an array', () => [], (inner: unknown) => [inner]],
    ['an object', () => ({}), (inner: unknown) => ({ inner })],
    ['a Set', () => new Set(), (inner: unknown) => new Set([inner])],
    ['a Map', () => new Map(), (inner: unknown) => new Map([['k', inner]])],
  ])('a chain of %s 20,000 deep has no key, and 200 deep it has one', (_kind, leaf, wrap) => {
    expect(keyOf({ chain: wrapped(20_000, leaf(), wrap) })).toBeUndefined();
    expect(keyOf({ chain: wrapped(200, leaf(), wrap) })).toBeString();
  });

  test.each([
    ['an array', () => [], (inner: unknown) => [inner, inner]],
    ['an object', () => ({}), (inner: unknown) => ({ a: inner, b: inner })],
    ['a Map', () => new Map(), (inner: unknown) => new Map([[inner, inner]])],
  ])(
    '%s held twice at each of 60 levels is written once a level, not 2^60 times',
    (_k, leaf, wrap) => {
      expect(keyOf({ tree: wrapped(60, leaf(), wrap) })).toBeString();
    },
  );

  test('a long list of ids is well inside the bound', () => {
    const friends = new Set(Array.from({ length: 10_000 }, () => crypto.randomUUID()));
    expect(keyOf({ friends })).toBeString();
  });

  test('one value held twice is not a cycle', () => {
    const shared = { id: 'x' };
    expect(keyOf({ a: shared, b: [shared, shared] })).toBeString();
  });

  test('one object held twice is not two that are alike: a rule can tell, so the key does', () => {
    const one = { id: 'x' };
    const like = (): object => ({ id: 'x' });
    type Facts = Readonly<Record<string, unknown>>;
    const facts: readonly (readonly [Facts, Facts])[] = [
      [{ pair: [one, one] }, { pair: [one, like()] }],
      [
        { own: one, all: new Set([one]) },
        { own: one, all: new Set([like()]) },
      ],
      [
        { own: one, by: new Map([[one, 1]]) },
        { own: one, by: new Map([[like(), 1]]) },
      ],
      [
        { a: { of: one }, b: one },
        { a: { of: one }, b: like() },
      ],
      // Which of two alike it is, is a difference too.
      [
        ((two) => ({ all: [one, two, one] }))(like()),
        ((two) => ({ all: [one, two, two] }))(like()),
      ],
    ];
    for (const [shared, apart] of facts) expect(keyOf(shared)).not.toBe(keyOf(apart));
    // Two actors resolved alike have one key, whichever objects theirs are.
    const resolved = (): Facts => ((own) => ({ own, all: new Set([own]) }))(like());
    expect(keyOf(resolved())).toBe(keyOf(resolved()));
  });
});
