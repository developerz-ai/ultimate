// How an operation's policy moved: breaking when a caller it let through is refused now, additive
// when it only lets more through, and said to be undecided when the manifest cannot tell. Judged
// on the rule's structure: which permissions it names decides nothing without how they are joined.

import { canonicalJson } from '@ultimat3/core';
import type { ManifestChange } from './diff-change';
import type { PolicyBearing, PolicyTree } from './policy-tree';
import { namesIn, readPolicyTree } from './policy-tree';

/** One caller a rule answers: the permissions held and the ones lacking that it turns on. */
interface Caller {
  readonly holds: ReadonlySet<string>;
  readonly lacks: ReadonlySet<string>;
}

const ANYONE: Caller = { holds: new Set(), lacks: new Set() };

/** Past this many a rule is not worked out: an `and` of wide `or`s multiplies them. */
const MAX_CALLERS = 4096;

/**
 * Every kind of caller `tree` answers `passes`, or `undefined` past `MAX_CALLERS`. For a caller who
 * is signed in; an anonymous one holds nothing, which `and` and `or` decide the same way.
 */
function callers(tree: PolicyTree, passes: boolean): readonly Caller[] | undefined {
  if (typeof tree === 'boolean') return tree === passes ? [ANYONE] : [];
  if (typeof tree === 'string') {
    const one = new Set([tree]);
    return [passes ? { ...ANYONE, holds: one } : { ...ANYONE, lacks: one }];
  }
  if ('not' in tree) return callers(tree.not, !passes);
  const each: (readonly Caller[])[] = [];
  for (const clause of 'and' in tree ? tree.and : tree.or) {
    const found = callers(clause, passes);
    if (found === undefined) return undefined;
    each.push(found);
  }
  // All clauses pass an `and`, one passes an `or`; and the other way round to be refused.
  if ('and' in tree !== passes) return each.flat().length > MAX_CALLERS ? undefined : each.flat();
  let all: readonly Caller[] = [ANYONE];
  for (const found of each) {
    if (all.length * found.length > MAX_CALLERS) return undefined;
    all = all.flatMap((one) => found.flatMap((other) => both(one, other)));
  }
  return all;
}

/** The caller who is both, or nobody: no one holds a permission and lacks it. */
function both(one: Caller, other: Caller): readonly Caller[] {
  const holds = new Set([...one.holds, ...other.holds]);
  const lacks = new Set([...one.lacks, ...other.lacks]);
  return [...holds].some((name) => lacks.has(name)) ? [] : [{ holds, lacks }];
}

/**
 * The plainest caller `from` lets through and `to` refuses; `null` when there is none, `undefined`
 * when either rule has more than `MAX_CALLERS` ways to pass and nothing was worked out.
 */
function refusedBy(from: PolicyTree, to: PolicyTree): Caller | null | undefined {
  const found = callers({ and: [from, { not: to }] }, true);
  if (found === undefined) return undefined;
  const size = (caller: Caller): number => caller.holds.size * MAX_CALLERS + caller.lacks.size;
  const [plainest = null] = [...found].sort(
    (a, b) => size(a) - size(b) || byText(described(a), described(b)),
  );
  return plainest;
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function described({ holds, lacks }: Caller): string {
  const held = [...holds].sort().join(' and ');
  const lacking = [...lacks].sort().join(' or ');
  if (held === '') return lacking === '' ? 'all callers' : `callers without ${lacking}`;
  return lacking === '' ? `callers with ${held}` : `callers with ${held} and without ${lacking}`;
}

const asksTwice = (tree: PolicyTree): boolean => {
  const names = namesIn(tree);
  return new Set(names).size < names.length;
};

export function diffPolicy(
  path: string,
  before: PolicyBearing,
  after: PolicyBearing,
): readonly ManifestChange[] {
  if (unmoved(before, after)) return [];
  const at = `${path}.policy`;
  const move = `policy ${before.policy ?? 'none'} -> ${after.policy ?? 'none'}`;
  const undecided = (why: string): readonly ManifestChange[] => [
    {
      kind: 'internal',
      path: at,
      detail: `${move}: cannot tell whether a caller is refused now, ${why}`,
      undecided: true,
    },
  ];
  const was = readPolicyTree(before);
  const now = readPolicyTree(after);
  if (was === undefined || now === undefined) {
    return undecided('the manifest does not say how one of the two rules is put together');
  }
  const refused = refusedBy(was, now);
  const served = refusedBy(now, was);
  if (refused === undefined || served === undefined) {
    return undecided('there are too many ways to pass one of the two rules');
  }
  // Each `can()` may carry a condition of its own, which no manifest holds. A caller refused by the
  // permissions alone is refused whatever the conditions say; that nobody is, is only known when
  // every permission is asked for once, so that the same name is the same clause on both sides.
  if (refused === null && (asksTwice(was) || asksTwice(now))) {
    return undecided('one permission is asked for twice, and each may carry its own condition');
  }
  if (refused === null && served === null) {
    return [{ kind: 'internal', path: at, detail: `${move}: the same callers pass` }];
  }
  return [
    ...(refused === null
      ? []
      : [
          {
            kind: 'breaking' as const,
            path: at,
            detail: `${move}: ${described(refused)} are refused now`,
          },
        ]),
    ...(served === null
      ? []
      : [
          {
            kind: 'additive' as const,
            path: at,
            detail: `${move}: ${described(served)} are served now`,
          },
        ]),
  ];
}

/**
 * The same label over the same permissions. An absent list is no evidence of a change: a file
 * written before the field existed must not report every operation the first time it is compared.
 */
function unmoved(before: PolicyBearing, after: PolicyBearing): boolean {
  if (before.policy !== after.policy) return false;
  const [was, now]: readonly unknown[] = [before.permissions, after.permissions];
  return was === undefined || now === undefined || canonicalJson(was) === canonicalJson(now);
}

/**
 * The strings in `policies` and `permissions` that are a rule's label and no permission: a
 * composite's `or(…)`, an `allow()`'s text. The operation that carries the rule is judged above, so
 * a label that came or went says nothing of its own.
 */
export function ruleLabels(operations: readonly PolicyBearing[]): ReadonlySet<string> {
  const permissions = new Set(operations.flatMap((one) => one.permissions ?? []));
  return new Set(
    operations.flatMap(({ policy, permissions: own }) =>
      policy === null || own === undefined || permissions.has(policy) ? [] : [policy],
    ),
  );
}
