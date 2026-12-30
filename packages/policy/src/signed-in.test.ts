// `signedIn()`: a person, and no permission asked for. The caller it exists for is one who has none:
// somebody `mfa.requiredFor` holds back, on the one action they must reach.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { actorOf, agentActor, anonymousActor, serviceActor, userActor } from '@ultimat3/core';
import { evaluate } from './evaluate';
import { guardPrimitive } from './guard-primitive';
import { clearPermissions, definePermissions } from './permissions';
import type { PolicyKind } from './policy';
import { allow, and, can, canActor, deny, not, or, policyPermissions } from './policy';
import { admitsAnonymous } from './policy-anonymous';
import { decideBeforeInput } from './pre-input';
import { clearRoles } from './roles';
import { policyScope, scoped } from './scope';
import { decidesWithoutRow, scopedFix } from './scope-fix';
import { signedIn } from './signed-in';
import { enforce, type Surface } from './surfaces';

/** Signed in and held back: who they are is known, and they hold nothing. */
const held = userActor({ id: 'ada', orgId: 'org-1', sessionId: 's-1' });
const member = userActor({ id: 'bob', permissions: ['post:read'] });
const agent = agentActor({ id: 'key-1', scopes: ['post:read'], permissions: ['post:read'] });
const service = serviceActor({ id: 'worker', scopes: ['post:read'] });
const SURFACES: readonly Surface[] = ['http', 'live', 'job', 'mcp'];

beforeEach(() => {
  clearPermissions();
  clearRoles();
  definePermissions(['post:read'] as const);
});
afterAll(() => {
  clearPermissions();
  clearRoles();
});

const codeFor = (policy: Parameters<typeof evaluate>[0], actor: typeof held | null) => {
  const { decision } = evaluate(policy, { actor, input: {} });
  return decision.allowed ? 'allowed' : decision.code;
};

describe('signedIn()', () => {
  test('admits a person who holds nothing, on every surface', () => {
    // The one the docs used to recommend refuses exactly them.
    expect(
      codeFor(
        canActor('post:read', () => true),
        held,
      ),
    ).toBe('X_FORBIDDEN');
    for (const surface of SURFACES) {
      for (const actor of [held, member]) {
        expect(enforce(surface, signedIn(), { actor, input: {} })).toBeUndefined();
      }
    }
  });

  test('refuses nobody signed in as such, however nobody is written', () => {
    for (const actor of [null, anonymousActor(), actorOf({ actor: anonymousActor() })]) {
      expect(codeFor(signedIn(), actor)).toBe('X_UNAUTHENTICATED');
    }
    expect(enforce('http', signedIn(), { actor: null, input: {} })).toMatchObject({ status: 401 });
    expect(admitsAnonymous(signedIn())).toBe(false);
    expect(admitsAnonymous(or(signedIn(), allow()))).toBe(true);
    expect(admitsAnonymous(not(signedIn()))).toBe(false);
  });

  test('refuses an agent and a service: they act by scopes, and this rule names none', () => {
    for (const actor of [agent, service]) expect(codeFor(signedIn(), actor)).toBe('X_FORBIDDEN');
    expect(enforce('mcp', signedIn(), { actor: agent, input: {} })).toMatchObject({
      isError: true,
    });
  });

  test('is decided before the input is parsed, and never looks at a row', () => {
    expect(decideBeforeInput(signedIn(), { actor: held })).toEqual({ allowed: true });
    expect(decideBeforeInput(signedIn(), { actor: null })).toMatchObject({
      code: 'X_UNAUTHENTICATED',
    });
    const early = guardPrimitive(
      'action',
      signedIn(),
      { stage: 'actor', name: 'x', actor: agent },
      'http',
    );
    expect(early?.code).toBe('X_FORBIDDEN');
    expect(decidesWithoutRow(signedIn())).toBe(true);
  });

  test('joins with the other clauses, and not() never turns "nobody" into a yes', () => {
    expect(codeFor(and(signedIn(), can('post:read')), held)).toBe('X_FORBIDDEN');
    expect(codeFor(and(signedIn(), can('post:read')), member)).toBe('allowed');
    expect(codeFor(or(can('post:read'), signedIn()), held)).toBe('allowed');
    expect(codeFor(or(signedIn(), deny('closed')), null)).toBe('X_UNAUTHENTICATED');
    expect(codeFor(not(signedIn()), null)).toBe('X_UNAUTHENTICATED');
    expect(codeFor(not(signedIn()), held)).toBe('X_FORBIDDEN');
  });

  test('names itself and no permission: a label, a permission clause that lists none, one trace entry', () => {
    const policy = and(signedIn(), can('post:read'));
    expect(policy.label).toBe('and(signed-in, post:read)');
    expect(policyPermissions(policy)).toEqual(['post:read']);
    expect(policyPermissions(signedIn())).toEqual([]);
    const { trace } = evaluate(policy, { actor: member, input: {} }, { trace: true });
    expect(trace.map(({ kind, label }) => [kind, label])).toContainEqual([
      'permission',
      'signed-in',
    ]);
    // An app that handles every kind has a handler for this one, and none that reads it as public.
    const handled: Record<PolicyKind, string> = {
      permission: 'asks who',
      allow: 'public',
      deny: 'closed',
      and: 'all',
      or: 'any',
      not: 'none',
    };
    expect(handled[signedIn().kind]).toBe('asks who');
  });

  test('carries a scope into SQL as any rule does, and the printed edit says who sees every row', () => {
    const own = scoped(signedIn(), (actor) => [{ column: 'userId', op: 'eq', value: actor?.id }]);
    expect(policyScope(own, held)).toEqual([{ column: 'userId', op: 'eq', value: 'ada' }]);
    expect(policyScope(own, null)).toEqual([{ column: 'userId', op: 'in', value: [] }]);
    expect(scopedFix(signedIn())).toStartWith(
      "policy: scoped(rule, (actor) => actor?.kind === 'user' ? [] : ",
    );
    expect(scopedFix(or(signedIn(), can('post:read')))).toContain(
      `(actor?.kind === 'user' || actorHas(actor, "post:read")) ? []`,
    );
  });
});
