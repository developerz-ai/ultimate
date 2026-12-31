// Whether a moved policy refuses a caller it served, judged on what the rule says and not on the
// names in it: under `or(...)` a permission gained lets more callers in and one dropped refuses
// some. Built from real policies, so the tree under test is the one `sources.ts` writes; every
// row is also read as an older build wrote it, with the label and the flat list alone.

import { describe, expect, test } from 'bun:test';
import { agentActor } from '@ultimat3/core';
import type { Policy } from '@ultimat3/policy';
import { allow, and, can, deny, evaluate, not, or, signedIn, testActor } from '@ultimat3/policy';
import type { ManifestSources } from './build';
import { buildManifest } from './build';
import { diffManifest } from './diff';
import { fixtureAction, fixtureManifest } from './diff-fixture';
import { diffPolicy } from './diff-policy';
import { policyTreeFact } from './policy-tree';
import type { Manifest } from './schema';

const read = can('org:read');
const manage = can('connector:manage');
const admin = can('org:admin');

/** Any of twelve: a wide `or` of single grants is one a real app writes. */
const wide = (count: number): Policy =>
  or(...Array.from({ length: count }, (_, i) => can(`area${String(i)}:read`)));

type Action = NonNullable<ManifestSources['actions']>[number];

const action = (name: string, policy: Policy): Action => ({
  ...fixtureAction(name, policy.label, true, [...policy.permissions]),
  ...policyTreeFact(policy),
});

/** What the CLI projects: every declared permission, and the label of every rule beside them. */
const manifest = (actions: readonly Action[], known: readonly string[]): Manifest =>
  fixtureManifest({
    actions,
    policies: [...new Set([...known, ...actions.map((one) => one.policy ?? '')])].map(
      (permission) => ({
        permission,
        enforcedIn: actions
          .filter((one) => one.policy === permission)
          .map((one) => `action:${one.name}`),
      }),
    ),
  });

/** The same manifest as a build older than `policyTree` wrote it. */
const older = (built: Manifest): Manifest => ({
  ...built,
  actions: built.actions.map(({ policyTree: _unknownThen, ...fact }) => fact),
});

const moved = (from: Policy, to: Policy) => {
  const known = [...new Set([...from.permissions, ...to.permissions])];
  const before = manifest([action('operation', from)], known);
  const after = manifest([action('operation', to)], known);
  return { before, after };
};

/** The kinds on the action's own line, and every breaking path of the whole diff. */
const verdict = (
  before: Manifest,
  after: Manifest,
): { readonly kinds: readonly string[]; readonly breaking: readonly string[] } => {
  const diff = diffManifest(before, after);
  return {
    kinds: diff.changes
      .filter((change) => change.path === 'actions.operation.policy')
      .map((change) => (change.undecided === true ? 'cannot tell' : change.kind)),
    breaking: diff.breaking.map((change) => change.path),
  };
};

const ROWS: readonly (readonly [string, Policy, Policy, readonly string[]])[] = [
  ['org:read to or(org:read, connector:manage)', read, or(read, manage), ['additive']],
  ['or(org:read, connector:manage) to org:read', or(read, manage), read, ['breaking']],
  ['org:read to and(org:read, connector:manage)', read, and(read, manage), ['breaking']],
  ['and(org:read, connector:manage) to org:read', and(read, manage), read, ['additive']],
  ['and(...) to or(...) of the same two', and(read, manage), or(read, manage), ['additive']],
  ['or(...) to and(...) of the same two', or(read, manage), and(read, manage), ['breaking']],
  ['one permission for another', read, manage, ['breaking', 'additive']],
  ['one alternative for another', or(read, manage), or(read, admin), ['breaking', 'additive']],
  [
    'a clause widened inside and(...)',
    and(read, manage),
    and(read, or(manage, admin)),
    ['additive'],
  ],
  [
    'a clause narrowed inside or(...)',
    or(read, manage),
    or(read, and(manage, admin)),
    ['breaking'],
  ],
  ['the same clauses in another order', or(read, manage), or(manage, read), ['internal']],
  ['everyone to one permission', allow('public'), read, ['breaking']],
  ['one permission to everyone', read, allow('public'), ['additive']],
  ['the label of an open rule', allow('public'), allow('sign-in'), ['internal']],
  ['a rule closed', read, deny('read-only (for now)'), ['breaking']],
  ['an exclusion added', read, and(read, not(manage)), ['breaking']],
  ['an exclusion lifted', and(read, not(manage)), read, ['additive']],
  ['one more of twelve alternatives', wide(12), wide(13), ['additive']],
  ['one fewer of thirteen alternatives', wide(13), wide(12), ['breaking']],
];

describe('a policy that moved', () => {
  test.each(ROWS)('%s', (_name, from, to, kinds) => {
    const { before, after } = moved(from, to);
    expect(verdict(before, after).kinds).toEqual([...kinds]);
    // Nothing else in the file calls a change breaking that this line does not.
    expect(verdict(before, after).breaking).toEqual(
      kinds.includes('breaking') ? ['actions.operation.policy'] : [],
    );
    // A base written before the tree was stored, against this build: the same verdict.
    expect(verdict(older(before), after)).toEqual(verdict(before, after));
  });

  test('the line names who is refused, and who is let in', () => {
    const { before, after } = moved(or(read, manage), or(read, admin));
    const { changes } = diffManifest(before, after);
    expect(
      changes
        .filter((change) => change.path === 'actions.operation.policy')
        .map((change) => change.detail),
    ).toEqual([
      'policy or(org:read, connector:manage) -> or(org:read, org:admin): callers with connector:manage and without org:admin or org:read are refused now',
      'policy or(org:read, connector:manage) -> or(org:read, org:admin): callers with org:admin and without connector:manage or org:read are served now',
    ]);
  });

  test('five operations that share one new alternative break nothing', () => {
    const names = ['operation', 'operationItems', 'cancel', 'pause', 'resume'];
    const known = ['org:read', 'connector:manage'];
    // One operation already asked for the alternative, so the label was enforced somewhere.
    const already = action('connectors', or(read, manage));
    const before = manifest([already, ...names.map((name) => action(name, read))], known);
    const after = manifest(
      [already, ...names.map((name) => action(name, or(read, manage)))],
      known,
    );
    expect(diffManifest(before, after).breaking).toEqual([]);
  });

  test('a new operation under a permission that was already enforced breaks nothing', () => {
    const before = manifest([action('operation', read)], ['org:read']);
    const after = manifest([action('operation', read), action('second', read)], ['org:read']);
    const diff = diffManifest(before, after);
    expect(diff.breaking).toEqual([]);
    expect(diff.additive.map((change) => change.path)).toEqual(['actions.second']);
  });

  test('a permission no rule names any more is still breaking: it is a permission, not a label', () => {
    const { before, after } = moved(and(read, manage), read);
    const undeclared: Manifest = {
      ...after,
      policies: after.policies.filter((one) => one.permission !== 'connector:manage'),
      permissions: after.permissions.filter((one) => one !== 'connector:manage'),
    };
    expect(verdict(before, undeclared).breaking).toEqual([
      'permissions.connector:manage',
      'policies.connector:manage',
    ]);
  });
});

describe('the verdict against the rules themselves', () => {
  const NAMES = ['a:x', 'b:x', 'c:x'] as const;
  type Name = (typeof NAMES)[number] | 'signed-in';
  const clause = (name: Name): Policy => (name === 'signed-in' ? signedIn() : can(name));
  /** Every rule of up to two clauses over the pool, each permission asked for at most once. */
  const rules = (pool: readonly Name[], depth: number): readonly Policy[] => {
    const plain = [allow('public'), deny('closed (now), later'), ...pool.map(clause)];
    if (depth === 0) return plain;
    const joined = pool.flatMap((name) => {
      const rest = pool.filter((other) => other > name);
      return rules(rest, depth - 1).flatMap((rule) => [
        and(clause(name), rule),
        or(clause(name), rule),
        and(clause(name), not(rule)),
      ]);
    });
    return [...plain, ...joined];
  };
  /** Every set of the permissions, held by a person and by an api key: `signedIn()` tells them apart. */
  const holders = [0, 1, 2, 3, 4, 5, 6, 7].flatMap((mask) => {
    const permissions = NAMES.filter((_, bit) => (mask & (1 << bit)) !== 0);
    return [
      testActor('u', { permissions }).actor,
      agentActor({ id: 'key', permissions, scopes: permissions }),
    ];
  });
  const passes = (rule: Policy): readonly boolean[] =>
    holders.map((actor) => evaluate(rule, { input: {}, actor }).allowed);

  test.each([
    ['permissions alone', NAMES],
    ['signedIn() among them', ['a:x', 'b:x', 'signed-in']],
  ] as const)(
    'says of every pair of rules what evaluating both for every caller says: %s',
    (_n, pool) => {
      const all = rules(pool, 2).map((rule) => ({ rule, passed: passes(rule) }));
      expect(all.length).toBeGreaterThan(50);
      for (const from of all) {
        for (const to of all) {
          if (from.rule.label === to.rule.label) continue;
          const kinds = diffPolicy('o', action('o', from.rule), action('o', to.rule));
          const refused = from.passed.some((passed, i) => passed && to.passed[i] === false);
          const served = to.passed.some((passed, i) => passed && from.passed[i] === false);
          const expected = [...(refused ? ['breaking'] : []), ...(served ? ['additive'] : [])];
          expect(
            kinds.map((change) => change.kind),
            `${from.rule.label} -> ${to.rule.label}`,
          ).toEqual(expected.length === 0 ? ['internal'] : (expected as never));
        }
      }
    },
  );
});

describe('signedIn(), which names no permission', () => {
  const line = (from: Policy, to: Policy) => {
    const { before, after } = moved(from, to);
    return diffManifest(before, after).changes.filter((one) => one.path.startsWith('actions.'));
  };

  test('is not the allow() its label and empty list would read back as', () => {
    expect(line(allow('public'), signedIn())).toMatchObject([
      { kind: 'breaking', path: 'actions.operation.policy' },
    ]);
    expect(line(signedIn(), allow('public'))).toMatchObject([{ kind: 'additive' }]);
    expect(line(signedIn(), signedIn())).toEqual([]);
  });

  test('against a permission, each lets in somebody the other refuses', () => {
    expect(line(read, signedIn()).map((one) => one.kind)).toEqual(['breaking', 'additive']);
    expect(line(read, or(read, signedIn())).map((one) => one.kind)).toEqual(['additive']);
    expect(line(signedIn(), and(signedIn(), read)).map((one) => one.kind)).toEqual(['breaking']);
  });
});

describe('a policy the manifest cannot decide', () => {
  const own = can<unknown, unknown>('org:read', () => false);
  const UNDECIDED: readonly (readonly [string, Policy, Policy])[] = [
    // Each `can()` may carry its own condition, and the manifest holds none of them: dropping the
    // second clause refuses whoever passed it alone.
    ['a permission asked for twice, once dropped', or(own, and(read, admin)), own],
    ['a permission asked for twice, once added', own, or(own, and(read, admin))],
    // 5^6 ways to pass.
    [
      'more ways to pass than are worth counting',
      and(
        ...Array.from({ length: 6 }, (_, i) =>
          or(...Array.from({ length: 5 }, (_u, j) => can(`a${String(i)}${String(j)}:x`))),
        ),
      ),
      or(read, manage),
    ],
  ];

  test.each(UNDECIDED)(
    '%s: it says so, and calls it neither breaking nor additive',
    (_n, from, to) => {
      const { before, after } = moved(from, to);
      expect(verdict(before, after)).toEqual({ kinds: ['cannot tell'], breaking: [] });
      const { undecided } = diffManifest(before, after);
      expect(undecided?.map((change) => change.path)).toEqual(['actions.operation.policy']);
      expect(undecided?.[0]?.detail).toContain('cannot tell whether a caller is refused now');
    },
  );

  // Pinned from wiki/Known-Gaps.md: a condition is code, and the manifest holds none.
  test('known gap: a can() that gains a condition is a change nobody is told of', () => {
    const { before, after } = moved(read, own);
    expect(diffManifest(before, after).changes).toEqual([]);
  });

  test('a caller who is refused whatever the conditions say is still breaking', () => {
    const { before, after } = moved(or(own, and(read, manage)), and(own, manage));
    expect(verdict(before, after).kinds).toEqual(['breaking']);
  });

  test('a rule this build did not make, and an older label no reader can take apart', () => {
    const foreign = { ...read, kind: 'quorum', label: 'two of three' } as unknown as Policy;
    expect(policyTreeFact(foreign)).toEqual({ policyTree: null });
    const { before, after } = moved(allow('public'), foreign);
    expect(verdict(before, after).kinds).toEqual(['cannot tell']);
    const odd = moved(or(read, deny('closed :) for now')), read);
    expect(verdict(odd.before, odd.after).kinds).toEqual(['internal']);
    expect(verdict(older(odd.before), odd.after).kinds).toEqual(['cannot tell']);
  });

  // A clause the list lacks is read as an `allow()`'s text, never as a permission, so the example
  // reads `org:read` or anyone: believed, it would be a verdict on a rule nobody declared.
  test('an older label that does not name every permission listed beside it is not believed', () => {
    const { before, after } = moved(or(read, manage), read);
    const damaged: Manifest = {
      ...older(before),
      actions: older(before).actions.map((one) => ({
        ...one,
        permissions: ['org:admin', 'org:read'],
      })),
    };
    expect(verdict(older(before), after).kinds).toEqual(['breaking']);
    expect(verdict(damaged, after).kinds).toEqual(['cannot tell']);
  });

  test('a tree edited by hand into something else is not read as one', () => {
    const { before, after } = moved(or(read, manage), read);
    for (const policyTree of [{ or: 'org:read' }, { xor: [] }, 7, null, { and: [null] }]) {
      const damaged = JSON.parse(JSON.stringify(before)) as Manifest;
      for (const fact of damaged.actions)
        (fact as { policyTree?: unknown }).policyTree = policyTree;
      expect(verdict(damaged, after).kinds).toEqual(['cannot tell']);
    }
  });
});

describe('the tree in the file', () => {
  test('written for a composite only: a plain rule is already whole in its label and permissions', () => {
    expect(policyTreeFact(read)).toEqual({});
    expect(policyTreeFact(allow('public'))).toEqual({});
    expect(policyTreeFact(deny('closed'))).toEqual({});
    // The one plain rule they do not say: beside its label the list is empty, as an `allow()`'s is.
    expect(policyTreeFact(signedIn())).toEqual({ policyTree: 'signed-in' });
    expect(policyTreeFact(or(read, and(manage, not(admin)), deny('no'), allow('x')))).toEqual({
      policyTree: {
        or: ['org:read', { and: ['connector:manage', { not: 'org:admin' }] }, false, true],
      },
    });
  });

  test('a rule that did not move reports nothing, against either form of the base', () => {
    const rules = [read, or(read, manage), and(read, or(manage, not(admin))), or(own2(), own2())];
    for (const rule of rules) {
      const { before, after } = moved(rule, rule);
      expect(diffManifest(before, after).changes).toEqual([]);
      expect(
        diffManifest(older(before), after).changes.filter((change) => change.path !== 'buildId'),
      ).toEqual([]);
    }
  });

  test('two builds of one rule write the same bytes', () => {
    const build = () =>
      buildManifest({
        app: { name: 'acme', version: '1.0.0' },
        actions: [action('operation', or(read, and(manage, admin)))],
      });
    expect(build()).toEqual(build());
  });
});

/** The same name twice, under two conditions. */
function own2(): Policy {
  return can('org:read', () => true);
}
