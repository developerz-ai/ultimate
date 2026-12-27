// `canInput()`: the permission first, then a predicate that is handed the actor and the input, and no row.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { ctxOf } from '@ultimat3/core';
import type { InputPolicyArgs } from './can-input';
import { canInput } from './can-input';
import { evaluate } from './evaluate';
import { can, denied, not } from './policy';
import { decideBeforeInput } from './pre-input';
import { clearRoles, restoreRoles, roleDeclarationSites, roleDefinitions } from './roles';
import { testActor } from './test-kit';

const foundRoles = roleDefinitions();
const foundRoleSites = roleDeclarationSites();
beforeEach(() => clearRoles());
afterAll(() => restoreRoles(foundRoles, foundRoleSites));

interface Input {
  readonly org: string;
}
const { actor } = testActor('ann', { permissions: ['post:read'] });
const { actor: nobody } = testActor('bob', { permissions: [] });

describe('canInput', () => {
  test('hands its predicate the actor, the input and the context, and has no row to hand', () => {
    const seen: InputPolicyArgs<Input>[] = [];
    const rule = canInput<Input>('post:read', (args) => {
      seen.push(args);
      return args.input.org === 'o1';
    });
    const ctx = ctxOf({ actor });
    expect(evaluate(rule, { actor, input: { org: 'o1' }, row: { id: 'p1' }, ctx }).allowed).toBe(
      true,
    );
    expect(evaluate(rule, { actor, input: { org: 'o2' }, row: null }).decision.allowed).toBe(false);
    expect(seen.map((args) => Object.keys(args).sort())).toEqual([
      ['actor', 'ctx', 'input'],
      ['actor', 'input'],
    ]);
  });

  test('refuses as can() does: the permission first, with the same words, and a reason of its own', () => {
    let asked = 0;
    const count = (): boolean => {
      asked += 1;
      return false;
    };
    const input = { org: 'o1' };
    for (const who of [null, nobody, actor]) {
      const [own, plain] = [canInput('post:read', count), can('post:read', count)].map((rule) =>
        evaluate(rule, { actor: who, input, row: null }),
      );
      expect(own).toEqual(plain as NonNullable<typeof plain>);
    }
    expect(asked).toBe(2);
    const said = canInput<Input>('post:read', () => denied('not this org', 'X_APP_ORG'));
    expect(evaluate(said, { actor, input, row: null }).decision).toEqual({
      allowed: false,
      reason: 'not this org',
      code: 'X_APP_ORG',
    });
  });

  test('is undecided before the input is parsed, but for whoever lacks the permission', () => {
    const rule = canInput<Input>('post:read', () => true);
    expect(decideBeforeInput(rule, { actor })).toBeUndefined();
    expect(decideBeforeInput(rule, { actor: nobody })?.allowed).toBe(false);
    expect(decideBeforeInput(not(rule), { actor })).toBeUndefined();
  });
});
