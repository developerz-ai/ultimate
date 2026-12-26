// Single responsibility: the edit a read prints for a rule whose scope is missing. Who sees every row
// is read off the rule's own clauses: a scope that forgot them would hide rows the rule admits.

import { renderFixLiteral } from '@ultimat3/core';
import type { Permission } from './permissions';
import type { PolicyKind } from './policy';
import type { PolicyScope } from './scope';

/** Permission clauses with no predicate: whoever holds the permission is admitted to every row. */
const grants = new WeakSet<object>();

/** Called by `policy.ts` for a `can(permission)` that asks nothing else. Never on the barrel. */
export const markGrant = (policy: object): void => {
  grants.add(policy);
};

/** Called by `scoped()`, which makes a new object of the policy it wraps: `made` decides as `from`. */
export const keepGrant = (from: object, made: object): void => {
  if (grants.has(from)) grants.add(made);
};

interface Clause {
  readonly kind: PolicyKind;
  readonly permissions: readonly Permission[];
  readonly children: readonly Clause[];
  readonly scope?: PolicyScope | undefined;
}

/**
 * Whether a clause's own scope leaves it every row, for everybody: one that takes no actor and answers
 * `[]`. Any other narrows somebody, and which of them is that function's to say, not this edit's.
 */
const leavesEveryRow = ({ scope }: Clause): boolean => {
  if (scope === undefined) return true;
  if (scope.length > 0) return false;
  try {
    return scope(null).length === 0;
  } catch {
    // It does look at who asks, whatever it declares.
    return false;
  }
};

/** The condition under which a clause admits an actor to every row, where its shape says so. */
const everyRow = (clause: Clause): string | undefined => {
  if (!leavesEveryRow(clause)) return undefined;
  if (grants.has(clause)) {
    return clause.permissions
      .map((permission) => `actorHas(actor, ${renderFixLiteral(permission, '<permission>')})`)
      .join(' && ');
  }
  if (clause.kind !== 'or' && clause.kind !== 'and') return undefined;
  const each = clause.children.map(everyRow);
  const said = each.filter((condition) => condition !== undefined);
  if (said.length === 0 || (clause.kind === 'and' && said.length < each.length)) return undefined;
  if (said.length === 1) return said[0];
  return `(${said.join(clause.kind === 'or' ? ' || ' : ' && ')})`;
};

/**
 * `policy: scoped(…)` for this rule, `[]` (every row) for whoever its clauses admit to every row. A
 * clause that says so in a predicate cannot be read here, and is left to be named.
 */
export const scopedFix = (rule: Clause): string =>
  `policy: scoped(rule, (actor) => ${everyRow(rule) ?? "actorHas(actor, '<permission>')"} ? [] : [{ column: 'ownerId', op: 'eq', value: actor?.id }])`;
