// Single responsibility: the edit a read prints for a rule whose scope is missing. Who sees every row
// is read off the rule's own clauses: a scope that forgot them would hide rows the rule admits.

import { renderFixLiteral } from '@ultimat3/core';
import type { Permission } from './permissions';
import type { PolicyKind } from './policy';
import { isBuilt } from './pre-input-brand';
import type { PolicyScope } from './scope';

/** Permission clauses with no predicate: whoever holds the permission is admitted to every row. */
const grants = new WeakSet<object>();

/** Rules with a function of an app's in them that is handed the row. */
const rowReaders = new WeakSet<object>();

/** Called by `policy.ts` for each permission clause, with what its predicate reads. Never on the barrel. */
export const markClause = (policy: object, reads: 'input' | 'actor' | undefined): void => {
  if (reads === undefined) grants.add(policy);
  if (reads === 'input') rowReaders.add(policy);
};

/** The rule each `scoped()` one wraps: it runs that one as it is by then, so it is judged by it then. */
const wrapped = new WeakMap<object, Clause>();

/** Called by `scoped()`. Never on the barrel. */
export const markWrapped = (carrying: object, policy: Clause): void => {
  wrapped.set(carrying, policy);
};

/** Called by `canInput()`, whose predicate is handed the actor and the input alone. Never on the barrel. */
export const markRowless = <P extends object>(policy: P): P => {
  rowReaders.delete(policy);
  return policy;
};

/**
 * Whether no clause of this rule is ever handed a row, so that what it decided without one it decides about
 * each. Known by how it was built, never by watching it run: `allow()`, `deny()`, `can(permission)`,
 * `canActor()` and `canInput()`, whose predicates are given no row, and `and`, `or`, `not` over those. An
 * app's own function may look at the row in a way nobody hears, so a rule with one is always `false`.
 */
export const decidesWithoutRow = (policy: Clause): boolean => {
  if (!isBuilt(policy) || rowReaders.has(policy)) return false;
  const rule = wrapped.get(policy);
  // It runs the wrapped one, whose children are its own.
  return rule === undefined ? policy.children.every(decidesWithoutRow) : decidesWithoutRow(rule);
};

/** Clauses that admit every person signed in to every row: `signedIn()` alone. */
const people = new WeakSet<object>();

/** Called by `signedIn()`. Never on the barrel. */
export const markSignedIn = (policy: object): void => {
  people.add(policy);
};

/** Clauses that admit everybody to every row: `allow()` alone. */
const open = new WeakSet<object>();

/** Called by `policy.ts` for each `allow()`. Never on the barrel. */
export const markPublic = (policy: object): void => {
  open.add(policy);
};

interface Clause {
  readonly kind: PolicyKind;
  readonly permissions: readonly Permission[];
  readonly children: readonly Clause[];
  readonly scope?: PolicyScope | undefined;
}

/** Whether a clause admits everybody to every row, where its shape says so: as `everyRow` reads it. */
const isOpen = (clause: Clause): boolean => {
  if (clause.scope !== undefined) return false;
  if (clause.kind === 'or') return clause.children.some(isOpen);
  if (clause.kind === 'and') return clause.children.length > 0 && clause.children.every(isOpen);
  return open.has(clause);
};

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
  if (people.has(clause)) return "actor?.kind === 'user'";
  if (clause.kind !== 'or' && clause.kind !== 'and') return undefined;
  const each = clause.children.filter((child) => !isOpen(child)).map(everyRow);
  const said = each.filter((condition) => condition !== undefined);
  if (said.length === 0 || (clause.kind === 'and' && said.length < each.length)) return undefined;
  if (said.length === 1) return said[0];
  return `(${said.join(clause.kind === 'or' ? ' || ' : ' && ')})`;
};

/**
 * `scoped(rule, …)` for this rule, `[]` (every row) for whoever its clauses admit to every row. A
 * clause that says so in a predicate, or in a scope, cannot be read here and is left to be named. A
 * rule that admits everybody to every row is given no condition at all: any would hide rows from them.
 */
export const scopedCall = (rule: Clause): string =>
  isOpen(rule)
    ? 'scoped(rule, () => [])'
    : `scoped(rule, (actor) => ${everyRow(rule) ?? "actorHas(actor, '<permission>')"} ? [] : [{ column: 'ownerId', op: 'eq', value: actor?.id }])`;

/** `scopedCall` as the `policy:` of a read: for a rule that hands down no scope of its own. */
export const scopedFix = (rule: Clause): string => `policy: ${scopedCall(rule)}`;
