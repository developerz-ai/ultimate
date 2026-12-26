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

interface Clause {
  readonly kind: PolicyKind;
  readonly permissions: readonly Permission[];
  readonly children: readonly Clause[];
  readonly scope?: PolicyScope | undefined;
}

/**
 * The condition under which a clause admits an actor to every row, where its shape says so. Not of one
 * with a scope of its own: whom that narrows is the function's to say, and this edit undoes none.
 */
const everyRow = (clause: Clause): string | undefined => {
  if (clause.scope !== undefined) return undefined;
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
 * clause that says so in a predicate, or in a scope, cannot be read here and is left to be named.
 */
export const scopedFix = (rule: Clause): string =>
  `policy: scoped(rule, (actor) => ${everyRow(rule) ?? "actorHas(actor, '<permission>')"} ? [] : [{ column: 'ownerId', op: 'eq', value: actor?.id }])`;
