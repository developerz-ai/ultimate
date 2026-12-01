import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { ctxOf } from '@ultimat3/core';
import { evaluate } from './evaluate';
import {
  clearPermissions,
  definePermissions,
  knownPermissions,
  permissionDeclarationSites,
  restorePermissions,
} from './permissions';
import type { ActorPolicyArgs, Policy } from './policy';
import { and, can, canActor, denied, not, or } from './policy';
import { admitsAnonymous } from './policy-anonymous';
import { decideBeforeInput, enforceBeforeInput } from './pre-input';
import type { Actor } from './roles';
import {
  clearRoles,
  defineRoles,
  restoreRoles,
  roleDeclarationSites,
  roleDefinitions,
} from './roles';
import { testActor } from './test-kit';

interface Input {
  readonly ownerId: string;
}

// Whatever an earlier file in this process declared, put back after: both registries are global.
const foundPermissions = knownPermissions();
const foundPermissionSites = permissionDeclarationSites();
const foundRoles = roleDefinitions();
const foundRoleSites = roleDeclarationSites();

/** Built after `beforeEach` seeds the permissions, so `can()`'s declaration check reads ours. */
let sessionOnly: Policy;

beforeEach(() => {
  clearPermissions();
  clearRoles();
  definePermissions(['org:read', 'post:read', 'staff:refund'] as const);
  defineRoles({
    member: { grants: ['org:read', 'post:read'] },
    staff: { grants: ['staff:refund'] },
  });
  // The case the clause exists for: refuse every bearer token, whatever it sends.
  sessionOnly = canActor('org:read', ({ actor }) =>
    actor.kind === 'agent' ? denied('needs a signed-in session', 'X_APP_SESSION_ONLY') : true,
  );
});

afterAll(() => {
  restorePermissions(foundPermissions, foundPermissionSites);
  restoreRoles(foundRoles, foundRoleSites);
});

const session = testActor('session', { roles: ['member'] }).actor;
const bearer: Actor = { ...testActor('bearer', { roles: ['member'] }).actor, kind: 'agent' };
const staff = testActor('staff', { roles: ['staff'] }).actor;

describe('canActor is decided before the input', () => {
  test('a denial is the before-input decision, its code and reason kept', () => {
    expect(decideBeforeInput(sessionOnly, { actor: bearer })).toEqual({
      allowed: false,
      reason: 'needs a signed-in session',
      code: 'X_APP_SESSION_ONLY',
    });
  });

  test('a passing clause allows before the input, as the full evaluation does', () => {
    expect(decideBeforeInput(sessionOnly, { actor: session })).toEqual({ allowed: true });
    expect(evaluate(sessionOnly, { input: { anything: 1 }, actor: session }).allowed).toBe(true);
  });

  test('false denies with the predicate reason can() gives', () => {
    const never = canActor('org:read', () => false);
    expect(decideBeforeInput(never, { actor: session })).toMatchObject({
      allowed: false,
      code: 'X_FORBIDDEN',
      reason: 'org:read predicate returned false',
    });
  });

  test('a null actor is X_UNAUTHENTICATED before the predicate runs, and anonymous is refused', () => {
    let ran = false;
    const rule = canActor('org:read', () => {
      ran = true;
      return true;
    });
    expect(decideBeforeInput(rule, { actor: null })).toMatchObject({
      allowed: false,
      code: 'X_UNAUTHENTICATED',
    });
    expect(evaluate(rule, { input: {}, actor: null }).allowed).toBe(false);
    expect(ran).toBe(false);
    expect(admitsAnonymous(rule)).toBe(false);
  });

  test('an actor without the permission is refused before the predicate runs', () => {
    let ran = false;
    const rule = canActor('org:read', () => {
      ran = true;
      return true;
    });
    expect(decideBeforeInput(rule, { actor: staff })).toMatchObject({
      allowed: false,
      code: 'X_FORBIDDEN',
      reason: 'actor lacks org:read',
    });
    expect(ran).toBe(false);
  });

  test('the predicate sees the actor and the exact ctx, never the input or a row', () => {
    const ctx = ctxOf({ actor: session });
    const seen: ActorPolicyArgs[] = [];
    const rule = canActor('org:read', (args) => {
      seen.push(args);
      return true;
    });
    decideBeforeInput(rule, { actor: session, ctx });
    evaluate(rule, { input: { ownerId: 'x' }, actor: session, row: { id: 'r' }, ctx });
    expect(seen).toHaveLength(2);
    for (const args of seen) {
      expect(Object.keys(args).sort()).toEqual(['actor', 'ctx']);
      expect(args.actor).toBe(session);
      expect(args.ctx).toBe(ctx);
    }
  });

  test('a predicate that throws leaves the clause undecided; the full evaluation still throws', () => {
    // A real defect, not a thrown verdict: calling a method the actor does not have.
    const rule = canActor('org:read', ({ actor }) =>
      (actor as unknown as { readonly boom: () => boolean }).boom(),
    );
    expect(decideBeforeInput(rule, { actor: session })).toBeUndefined();
    expect(() => evaluate(rule, { input: {}, actor: session })).toThrow(TypeError);
  });

  test('a decision whose allowed getter throws is undecided too, never a throw before input', () => {
    const rule = canActor(
      'org:read',
      () =>
        Object.defineProperty({ reason: 'r', code: 'X_FORBIDDEN' }, 'allowed', {
          enumerable: true,
          get: () => (null as unknown as { readonly flag: boolean }).flag,
        }) as unknown as boolean,
    );
    expect(decideBeforeInput(rule, { actor: session })).toBeUndefined();
    expect(() => evaluate(rule, { input: {}, actor: session })).toThrow(TypeError);
  });

  test('enforceBeforeInput answers the denial in the surface shape', () => {
    expect(enforceBeforeInput('http', sessionOnly, { actor: bearer })).toMatchObject({
      status: 403,
      problem: { code: 'X_APP_SESSION_ONLY', detail: 'needs a signed-in session' },
    });
    expect(enforceBeforeInput('http', sessionOnly, { actor: session })).toBeUndefined();
  });

  test('it is a permission clause to every reader of the tree', () => {
    expect(sessionOnly.kind).toBe('permission');
    expect(sessionOnly.label).toBe('org:read');
    expect(sessionOnly.permissions).toEqual(['org:read']);
  });
});

describe('canActor among ordinary clauses', () => {
  const owns = can<Input>('post:read', ({ actor, input }) => input.ownerId === actor?.id);

  test('its denial sinks a conjunction past an undecided can(p, pred)', () => {
    expect(decideBeforeInput(and(owns, sessionOnly), { actor: bearer })).toMatchObject({
      allowed: false,
      code: 'X_APP_SESSION_ONLY',
    });
  });

  test('its pass leaves an input-reading clause to decide after the parse', () => {
    expect(decideBeforeInput(and(sessionOnly, owns), { actor: session })).toBeUndefined();
    const rule = and(sessionOnly, owns);
    expect(evaluate(rule, { input: { ownerId: session.id }, actor: session }).allowed).toBe(true);
    expect(evaluate(rule, { input: { ownerId: 'other' }, actor: session }).allowed).toBe(false);
  });

  test('or and not combine it exactly as they combine can()', () => {
    expect(decideBeforeInput(or(sessionOnly, can('staff:refund')), { actor: session })).toEqual({
      allowed: true,
    });
    expect(
      decideBeforeInput(or(sessionOnly, can('staff:refund')), { actor: bearer }),
    ).toMatchObject({ allowed: false, reason: 'actor lacks staff:refund' }); // `or`: the last denial
    expect(
      decideBeforeInput(or(can('staff:refund'), sessionOnly), { actor: bearer }),
    ).toMatchObject({ allowed: false, code: 'X_APP_SESSION_ONLY' });
    expect(decideBeforeInput(not(sessionOnly), { actor: bearer })).toEqual({ allowed: true });
    expect(decideBeforeInput(not(sessionOnly), { actor: null })).toMatchObject({
      code: 'X_UNAUTHENTICATED',
    });
  });

  test('before-input and full evaluation agree for every actor', () => {
    const rules = [
      sessionOnly,
      and(sessionOnly, can('post:read')),
      or(sessionOnly, can('staff:refund')),
    ];
    for (const rule of rules) {
      for (const actor of [session, bearer, staff, null]) {
        const before = decideBeforeInput(rule, { actor });
        const after = evaluate(rule, { input: { ownerId: 'x' }, actor }).decision;
        expect(before).toEqual(after);
      }
    }
  });
});
