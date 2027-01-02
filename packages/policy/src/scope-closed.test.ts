// `closedNode`, through the door every read uses: what `policyScope` hands down for a comparison the caller
// has no value for. No row, whichever operator and however deep; `neq` alone as it was written.

import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { resetInstrumentation, subscribe, userActor } from '@ultimat3/core';
import { clearPermissions, definePermissions } from './permissions';
import { can } from './policy';
import { clearRoles, defineRoles } from './roles';
import {
  policyScope,
  resetScopeWarnings,
  SCOPE_NO_VALUE,
  type ScopeCondition,
  type ScopeNode,
  scoped,
} from './scope';
import { testActor } from './test-kit';

beforeEach(() => {
  clearPermissions();
  clearRoles();
  definePermissions(['post:read'] as const);
  defineRoles({ member: { grants: ['post:read'] } });
});

afterAll(() => {
  clearPermissions();
  clearRoles();
});

const member = () => testActor('m1', { roles: ['member'], orgId: 'org-1' }).actor;

/**
 * `value: actor?.orgId` is how a scope is written, and an actor in no org has none. What each operator
 * made of that differed: `eq` was "no row" in SQL and "every empty column" on a live screen, `neq` was
 * every row with a value and `in: [undefined]` every row without one, everywhere. A caller who lacks
 * the fact a scope compares is admitted to nothing by that comparison. `neq` alone stands until a major.
 */
describe('a condition with no value to compare admits no row', () => {
  const nobody: ScopeCondition = { column: 'orgId', op: 'in', value: [] };
  // Core's own constructor: `testActor` writes `orgId: null`, a value no typed actor carries.
  const orgless = () => userActor({ id: 'm2', roles: ['member'] });
  const asked = (node: ScopeNode) =>
    policyScope(
      scoped(can('post:read'), () => [node]),
      member(),
    );

  test('an actor without the fact the scope compares', () => {
    const rule = scoped(can('post:read'), (actor) => [
      { column: 'orgId', op: 'eq', value: actor?.orgId },
    ]);
    expect(policyScope(rule, orgless())).toEqual([nobody]);
    expect(policyScope(rule, null)).toEqual([nobody]);
    expect(policyScope(rule, member())).toEqual([{ column: 'orgId', op: 'eq', value: 'org-1' }]);
  });

  test.each(['eq', 'in', 'gt', 'gte', 'lt', 'lte'] as const)(
    '%s, with undefined and with no value written at all',
    (op) => {
      expect(asked({ column: 'orgId', op, value: undefined })).toEqual([nobody]);
      expect(asked({ column: 'orgId', op })).toEqual([nobody]);
    },
  );

  test('in a list, the member that is missing is left out and the others stand', () => {
    expect(asked({ column: 'orgId', op: 'in', value: [undefined] })).toEqual([nobody]);
    expect(asked({ column: 'orgId', op: 'in', value: [undefined, 'org-2', null] })).toEqual([
      { column: 'orgId', op: 'in', value: ['org-2', null] },
    ]);
  });

  test('a list that IS the value, of a JSON column, is never compared as a shorter one', () => {
    for (const op of ['eq', 'gt', 'gte', 'lt', 'lte'] as const) {
      expect(asked({ column: 'tags', op, value: [undefined, 1] })).toEqual([
        { ...nobody, column: 'tags' },
      ]);
      expect(asked({ column: 'tags', op, value: [1, null] })).toEqual([
        { column: 'tags', op, value: [1, null] },
      ]);
    }
    const unequal: ScopeCondition = { column: 'tags', op: 'neq', value: [undefined, 1] };
    expect(asked(unequal)).toStrictEqual([unequal]);
  });

  test('missing inside the value counts as missing, at any depth: `{ org: undefined }` is stored as `{}`', () => {
    const column = 'meta';
    const loop: Record<string, unknown> = { org: 'a' };
    loop['self'] = loop;
    for (const value of [
      { org: undefined },
      { a: { b: [{ c: undefined }] } },
      [{ org: undefined }],
      [[undefined]],
      // A hole is no value of its list, and is sent as `null`.
      { tags: new Array(1) },
      new Array(1),
      { ...loop, more: undefined },
    ]) {
      for (const op of ['eq', 'gt', 'lte'] as const) {
        expect(asked({ column, op, value })).toEqual([{ ...nobody, column }]);
      }
    }
    // A member of an `in` list is left out as a bare one is, and the others stand.
    expect(
      asked({ column, op: 'in', value: [{ org: undefined }, { org: 'a' }, undefined, null] }),
    ).toEqual([{ column, op: 'in', value: [{ org: 'a' }, null] }]);
    // What holds every value stands: a null, a cycle, and an object that writes its own JSON.
    const own = { missing: undefined, toJSON: () => '2026' };
    for (const value of [{ org: null }, loop, own, new Date(0), new Uint8Array(3)]) {
      expect(asked({ column, op: 'eq', value })).toStrictEqual([{ column, op: 'eq', value }]);
    }
    const unequal: ScopeCondition = { column, op: 'neq', value: { org: undefined } };
    expect(asked(unequal)).toStrictEqual([unequal]);
  });

  test('a node of two shapes is refused: one of them was handed down and the other was not', () => {
    const org: ScopeCondition = { column: 'orgId', op: 'eq', value: 'org-1' };
    const via = { column: 'authorId', entity: 'friendships', target: 'friendId' };
    const both: readonly unknown[] = [
      { ...org, or: [org] },
      { ...org, and: [org] },
      { or: [org], and: [org] },
      { via, where: [org], or: [org] },
      { none: via, where: [org], ...org },
      { ...org, where: [org] },
      { or: [org], column: 'orgId' },
    ];
    for (const node of both) {
      for (const tree of [node, { or: [org, node] }, { via, where: [node] }]) {
        const refused = (): unknown => asked(tree as ScopeNode);
        expect(refused).toThrow(/X_POLICY_PREDICATE_NON_ANSWER/);
        expect(refused).toThrow(/two shapes/);
      }
    }
    expect(asked({ ...org, or: undefined } as unknown as ScopeNode)).toHaveLength(1);
  });

  test('a key that says `undefined` is not handed on: a reader that asks `in` would take it for a shape', () => {
    const empty = {
      or: undefined,
      and: undefined,
      via: undefined,
      none: undefined,
      where: undefined,
    };
    const keysOf = (node: unknown): string[] =>
      policyScope(
        scoped(can('post:read'), () => [{ ...empty, ...(node as object) } as unknown as ScopeNode]),
        member(),
      )?.map((one) => Object.keys(one).sort().join()) ?? [];
    expect(keysOf({ column: 'orgId', op: 'eq', value: 'o1' })).toEqual(['column,op,value']);
    expect(keysOf({ column: 'tags', op: 'in', value: ['a'] })).toEqual(['column,op,value']);
    expect(keysOf({ column: 'orgId', op: 'neq', value: undefined })).toEqual(['column,op,value']);
    expect(keysOf({ column: 'deletedAt', op: 'is-null' })).toEqual(['column,op']);
    expect(keysOf({ or: [] })).toEqual(['or']);
    // Past the type: entity's negated hop.
    const hop = { column: 'id', entity: 'blocks', target: 'userId' };
    expect(keysOf({ none: hop, where: [{ column: 'a', op: 'eq', value: 1 }] })).toEqual([
      'none,where',
    ]);
    expect(keysOf({ none: hop })).toEqual(['none']);
  });

  test('at every depth: in an or, an and, and behind a hop', () => {
    const missing: ScopeNode = { column: 'orgId', op: 'gt', value: undefined };
    const via = { column: 'authorId', entity: 'friendships', target: 'friendId' };
    expect(asked({ or: [missing, { and: [missing] }, { via, where: [missing] }] })).toEqual([
      { or: [nobody, { and: [nobody] }, { via, where: [nobody] }] },
    ]);
  });

  /**
   * `none` is no scope node, and the type refuses it. Handed over past the type, "no row of the blocks
   * matches" is true of every row: a rewrite that is safe above it opens everything below it, and hides
   * the `undefined` entity refuses there. So the whole hop admits nobody.
   */
  test('under a negated hop the hop itself admits no row, never every row', () => {
    const none = { column: 'authorId', entity: 'blocks', target: 'blockedId' };
    const hop = (where: readonly unknown[]) => ({ none, where }) as unknown as ScopeNode;
    const missing = { column: 'byId', op: 'eq', value: undefined };
    const listed = { column: 'byId', op: 'in', value: ['m1', undefined] };
    const via = { column: 'byId', entity: 'people', target: 'id' };
    for (const where of [
      [missing],
      [{ ...missing, op: 'neq' }],
      [listed],
      [{ or: [{ column: 'byId', op: 'eq', value: 'm1' }, missing] }],
      [{ and: [missing] }],
      [{ via, where: [missing] }],
      [{ none, where: [missing] }],
    ]) {
      expect(asked(hop(where))).toEqual([{ or: [] }]);
    }
    const complete = [
      { column: 'byId', op: 'eq', value: 'm1' },
      { column: 'endedAt', op: 'is-null' },
    ];
    const handed = asked(hop(complete));
    expect(handed as unknown).toEqual([{ none, where: complete }]);
    expect(Object.isFrozen(handed?.[0])).toBe(true);
    // Whoever holds the tree writes another target into it: the read keeps the one it was asked with.
    none.target = 'id';
    expect(handed as unknown).toEqual([
      { none: { ...none, target: 'blockedId' }, where: complete },
    ]);
    // The caller's own object is theirs, and is not frozen under them.
    expect(Object.isFrozen(none)).toBe(false);
  });

  // Entity refuses each by name (`X_ENTITY_PREDICATE_NODE_INVALID`); a TypeError here came before it.
  test('a group or a hop with no list is handed on for the read to refuse, at every depth', () => {
    const none = { column: 'authorId', entity: 'blocks', target: 'blockedId' };
    const via = { column: 'byId', entity: 'people', target: 'id' };
    const org: ScopeCondition = { column: 'orgId', op: 'eq', value: 'org-1' };
    for (const [broken, handed] of [
      [{ none, where: null }, { none }],
      [{ via, where: null }],
      [{ or: null }],
      [{ and: 'orgId' }],
    ] as const) {
      for (const around of [
        (node: unknown) => node,
        (node: unknown) => ({ or: [org, node] }),
        (node: unknown) => ({ via, where: [node] }),
        (node: unknown) => ({ none, where: [org, node] }),
      ]) {
        const answered: unknown = asked(around(broken) as ScopeNode);
        expect(answered).toEqual([around(handed ?? broken)]);
      }
    }
  });

  // `meta.org = undefined` after the check is sent as `{}`: another question than the one that passed.
  test('a JSON value is the read’s own copy: whoever holds the object cannot edit the read', () => {
    const meta: { org?: string | undefined; tags: string[] } = { org: 'a', tags: ['x'] };
    const at = new Date(0);
    const node = { column: 'meta', op: 'eq', value: { deep: [meta], at } } as const;
    const handed = [asked(node), asked({ or: [{ ...node, op: 'in', value: [meta] }] })];
    meta.org = undefined;
    meta.tags.push('y');
    const kept = { org: 'a', tags: ['x'] };
    expect(handed).toStrictEqual([
      [{ column: 'meta', op: 'eq', value: { deep: [kept], at } }],
      [{ or: [{ column: 'meta', op: 'in', value: [kept] }] }],
    ]);
    const value = Reflect.get(handed[0]?.[0] ?? {}, 'value');
    expect(Object.isFrozen(value)).toBe(true);
    expect(Object.isFrozen(value.deep[0].tags)).toBe(true);
    // The caller's own stays theirs, and a cycle and a deep value end.
    expect(Object.isFrozen(meta)).toBe(false);
    let deep: unknown = 'end';
    for (let level = 0; level < 50_000; level += 1) deep = [deep];
    expect(asked({ column: 'meta', op: 'eq', value: deep })).toHaveLength(1);
  });

  // Spread into a plain list it lost the `toJSON`, and the read compared what the list holds instead.
  test('a list that writes its own JSON is handed on as it is, at every depth, as a class’s object is', () => {
    const says = (): string => 'told';
    class Rows extends Array<unknown> {
      toJSON(): string {
        return says();
      }
    }
    const json = (value: unknown): string =>
      JSON.stringify(
        asked({ column: 'meta', op: 'eq', value })?.map((one) => Reflect.get(one, 'value')),
      );
    for (const own of [
      Object.assign([1, 2], { toJSON: says }),
      Rows.of(1, 2),
      Object.assign(new Date(0), { toJSON: says }),
      { a: 1, toJSON: says },
      new (class {
        toJSON = says;
      })(),
    ]) {
      expect(json(own)).toBe('["told"]');
      expect(json({ deep: [own] })).toBe('[{"deep":["told"]}]');
      expect(json([own])).toBe('[["told"]]');
    }
    // The list of an `in` is no value: its members are, each the read's own copy.
    const member = { org: 'a' };
    const handed = asked({ column: 'meta', op: 'in', value: Rows.of(member, undefined) });
    member.org = 'b';
    expect(JSON.stringify(handed)).toBe('[{"column":"meta","op":"in","value":[{"org":"a"}]}]');
  });

  test('neq is handed on as it was written, at every depth: a public page keeps the rows it shows', () => {
    const missing: ScopeNode = { column: 'orgId', op: 'neq', value: undefined };
    for (const node of [
      missing,
      { column: 'orgId', op: 'neq' },
      { or: [{ and: [missing] }] },
    ] as const) {
      const handed = asked(node);
      expect(handed).toStrictEqual([node]);
      expect(Object.isFrozen(handed?.[0])).toBe(true);
    }
  });

  test('neq is said once per rule, with the edit that keeps its rows; eq and in are not', () => {
    resetScopeWarnings();
    const said: Readonly<Record<string, unknown>>[] = [];
    subscribe('log.record', ({ payload }) => {
      if (payload.message === SCOPE_NO_VALUE) said.push(payload.fields);
    });
    const with$ = (op: 'eq' | 'neq') =>
      scoped(can('post:read'), (actor) => [{ column: 'ownerId', op, value: actor?.id }]);
    policyScope(with$('eq'), null, 'feed');
    const others = with$('neq');
    policyScope(others, member(), 'feed');
    expect(said).toEqual([]);
    for (let time = 0; time < 3; time += 1) policyScope(others, null, 'feed');
    expect(said).toMatchObject([{ rule: others.label, reader: 'feed', column: 'ownerId' }]);
    expect(String(said[0]?.['cause'])).toContain('every row whose ownerId is not empty');
    // The rule's own operand is kept: which fact of the actor it is, this cannot know.
    expect(String(said[0]?.['fix'])).toStartWith(
      "[value === undefined ? { column: 'ownerId', op: 'is-not-null' } : { column: 'ownerId', op: 'neq', value }]",
    );
    expect(String(said[0]?.['fix'])).not.toContain('actor.');
    // Pasted into the app's code, so a name that would not be one string there is not written at all.
    const odd = scoped(can('post:read'), (actor) => [
      { column: "a' + b", op: 'neq', value: actor?.id },
    ]);
    policyScope(odd, null, 'feed');
    expect(String(said[1]?.['fix'])).toContain("? { column: '<column>', op: 'is-not-null' } :");
    resetInstrumentation();
  });

  test('null is a value: it still asks for the rows whose column is empty, or is not', () => {
    for (const op of ['eq', 'neq'] as const) {
      const empty: ScopeCondition = { column: 'orgId', op, value: null };
      expect(asked(empty)).toEqual([empty]);
    }
    const list: ScopeCondition = { column: 'orgId', op: 'in', value: [null] };
    expect(asked(list)).toEqual([list]);
    for (const op of ['is-null', 'is-not-null'] as const) {
      expect(asked({ column: 'orgId', op })).toEqual([{ column: 'orgId', op }]);
    }
  });
});
