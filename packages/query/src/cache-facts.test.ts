// Single responsibility: the actor's facts are part of who a cached read is kept for. Two fact sets
// are two entries, the same facts are one, and an actor with a fact no key can name has no entry.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { isolateTiers, lruTier, registerTier, resetTiers } from '@ultimat3/cache';
import type { ActorFactMap } from '@ultimat3/core';
import { ctxOf, userActor, withFacts } from '@ultimat3/core';
import { allow } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import type { QueryCacheScope } from './cache';
import { readAuthority } from './cache';
import { query } from './query';
import { runQuery } from './read';
import { registerQuery, resetQueries } from './registry';
import { from } from './source';

interface Row {
  readonly id: string;
  readonly team: string;
}

/** `ActorFacts` is the app's to declare; this suite declares none, so the map is widened here. */
type Facts = Readonly<Record<string, unknown>>;
const actorWith = (facts: Facts, orgId?: string) =>
  userActor({ id: 'u1', orgId, facts: facts as ActorFactMap });

let reads = 0;
const teamRows = (scope?: QueryCacheScope, cached = true) =>
  registerQuery(
    'teamRows',
    query({
      input: t.object({}),
      policy: allow(),
      ...(cached
        ? {
            cache: {
              tags: [{ entity: 'teams' }],
              ttlMs: 60_000,
              ...(scope === undefined ? {} : { scope }),
            },
          }
        : {}),
      sql: (_input, ctx) =>
        from<Row>('teams', () => {
          reads += 1;
          const facts: Facts = ctx.actor.facts ?? {};
          return [{ id: '1', team: String(facts['teamId'] ?? 'none') }];
        }),
    }),
  );
const teamOf = async (target: ReturnType<typeof teamRows>, ctx: ReturnType<typeof ctxOf>) =>
  ((await runQuery(target, {}, { ctx })) as readonly Row[])[0]?.team;

let restore: (() => void) | undefined;
beforeEach(() => {
  resetQueries();
  reads = 0;
  restore?.();
  restore = isolateTiers();
  resetTiers();
  registerTier(lruTier());
});
afterAll(() => restore?.());

describe('a cached read of an actor with facts', () => {
  test('is kept per fact set, and shared by equal ones', async () => {
    const target = teamRows();
    const ask = (facts: Facts) => teamOf(target, ctxOf({ actor: actorWith(facts) }));

    expect(await ask({ teamId: 't1', friends: new Set(['a', 'b']) })).toBe('t1');
    expect(await ask({ teamId: 't2', friends: new Set(['a', 'b']) })).toBe('t2');
    expect(await ask({ teamId: 't1', friends: new Set(['a']) })).toBe('t1');
    expect(reads).toBe(3);
    // Another request of the same person, whose facts are resolved again.
    expect(await ask({ teamId: 't1', friends: new Set(['a', 'b']) })).toBe('t1');
    expect(reads).toBe(3);
    // In another order: whether that is one key or two, it is that person's own answer.
    expect(await ask({ friends: new Set(['b', 'a']), teamId: 't1' })).toBe('t1');
  });

  test('is kept apart from the same actor with none', async () => {
    const target = teamRows();
    expect(await teamOf(target, ctxOf({ actor: actorWith({ teamId: 't1' }) }))).toBe('t1');
    expect(await teamOf(target, ctxOf({ actor: actorWith({}) }))).toBe('none');
  });

  test("scope: 'tenant' says every member gets the same rows, so no fact is in its key", async () => {
    const target = teamRows('tenant');
    await teamOf(target, ctxOf({ actor: actorWith({ teamId: 't1' }, 'org-a') }));
    await teamOf(target, ctxOf({ actor: actorWith({ teamId: 't2' }, 'org-a') }));
    expect(reads).toBe(1);
    // With no org it narrows to the actor, facts included.
    expect(await teamOf(target, ctxOf({ actor: actorWith({ teamId: 't1' }) }))).toBe('t1');
    expect(await teamOf(target, ctxOf({ actor: actorWith({ teamId: 't2' }) }))).toBe('t2');
  });
});

describe('a fact no key can name', () => {
  const unnamed = (teamId: string) => actorWith({ teamId, can: () => true });

  test('skips the tier for that actor and still answers once per request', async () => {
    const target = teamRows();
    const ctx = ctxOf({ actor: unnamed('t1') });
    expect(await teamOf(target, ctx)).toBe('t1');
    expect(await teamOf(target, ctx)).toBe('t1');
    expect(reads).toBe(1);
    expect(await teamOf(target, ctxOf({ actor: unnamed('t2') }))).toBe('t2');
    expect(await teamOf(target, ctxOf({ actor: unnamed('t1') }))).toBe('t1');
    expect(reads).toBe(3);
  });

  test('gives readAuthority an authority that is that actor object’s alone', () => {
    const one = unnamed('t1');
    expect(readAuthority(one, 'actor')).toBe(readAuthority(one, 'actor'));
    expect(readAuthority(one, 'actor')).not.toBe(readAuthority(unnamed('t1'), 'actor'));
    expect(readAuthority(one, 'global')).toBe('*');
  });

  // No name to list, so an actor with nothing else passed for one with no facts at all.
  test('is also one under a symbol, whose read nobody else of that id is handed', () => {
    const TIER = Symbol('tier');
    const tiered = (tier: string) => actorWith({ [TIER]: tier } as Facts);
    const pro = tiered('pro');
    expect(readAuthority(pro, 'actor')).toBe(readAuthority(pro, 'actor'));
    expect(readAuthority(pro, 'actor')).not.toBe(readAuthority(tiered('free'), 'actor'));
    expect(readAuthority(pro, 'actor')).not.toBe(readAuthority(actorWith({}), 'actor'));
  });
});

describe('the request memo of a read with no cache:', () => {
  test('is one read per actor, and another once the facts were resolved again', async () => {
    const target = teamRows(undefined, false);
    const actor = actorWith({ teamId: 't1' });
    // One request object whose actor is replaced while it runs, as the HTTP pipeline replaces it.
    const ctx = Object.assign({}, ctxOf({ actor }));
    expect(await teamOf(target, ctx)).toBe('t1');
    expect(await teamOf(target, ctx)).toBe('t1');
    expect(reads).toBe(1);
    Object.assign(ctx, { actor: withFacts(actor, { teamId: 't2' } as ActorFactMap) });
    expect(await teamOf(target, ctx)).toBe('t2');
  });
});
