// A policy's second projection: `scope(actor) → where`, the predicate a read hands the database so
// the visible rows arrive as one page, index-served, instead of a JS filter over an over-fetch. The
// JS rule stays the authority and still runs on every row returned. This file declares the shape and
// attaches it; composing it into a read is `@ultimat3/query`'s, which may import both sides.
import { logger } from '@ultimat3/core';
import type { Permission } from './permissions';
import type { Policy, PolicyKind } from './policy';
import { markPreInput, preInputRun } from './pre-input-brand';
import type { Actor } from './roles';
import { closedNode } from './scope-closed';
import { markWrapped, scopedCall, scopedFix } from './scope-fix';

/**
 * The comparisons a scope may hand down — the entity chain's `andWhere` operators that compare a
 * column to a value. Restated rather than imported: `@ultimat3/entity` is this package's tier, and a
 * sideways import is a boundaries error. Every member is one of entity's `OPERATORS`; the composer
 * in `@ultimat3/query` (tier 3, which sees both) is where that subset is pinned.
 */
export type ScopeOperator =
  'eq' | 'neq' | 'in' | 'gt' | 'gte' | 'lt' | 'lte' | 'is-null' | 'is-not-null';

/**
 * A column of the row the policy decides about; `string` for an untyped row (`keyof unknown` is
 * `never`). `NonNullable`, because a policy's row is often `Post | null` and `keyof` of a union with
 * `null` is `never` too.
 */
export type ScopeColumn<R> = unknown extends R ? string : Extract<keyof NonNullable<R>, string>;

/** One condition: entity's `Predicate` (`{ column, op, value }`), typed over the policy's row. */
export interface ScopeCondition<R = unknown> {
  readonly column: ScopeColumn<R>;
  readonly op: ScopeOperator;
  /**
   * Absent for `is-null` / `is-not-null`; an array for `in`. Always bound, never spliced. `undefined`
   * (`actor?.orgId` of nobody) admits no row, but for `neq`: every row whose column is not empty, until the
   * next major (`SCOPE_NO_VALUE`). `null` is a value.
   */
  readonly value?: unknown;
}

/** Any one member holds. `[]` holds for no row — a scope that admits nobody. */
export interface ScopeOr<R = unknown> {
  readonly or: readonly ScopeNode<R>[];
}

/** Every member holds — the conjunction one arm of an `or` needs (`friends` AND a friend's). */
export interface ScopeAnd<R = unknown> {
  readonly and: readonly ScopeNode<R>[];
}

/**
 * A relation hop: the row's `column` is the `target` column of some row of `entity` (by NAME)
 * matching `where` — `author_id in (select friend_id from friendships where …)`. The inner level is
 * the target's, untyped here; its tenant and soft delete apply inside, as a read of it would.
 */
export interface ScopeVia<R = unknown> {
  readonly via: {
    readonly column: ScopeColumn<R>;
    readonly entity: string;
    readonly target: string;
  };
  readonly where: readonly ScopeNode[];
}

/**
 * One node of a scope — `@ultimat3/entity`'s `PredicateNode`, restated structurally (same tier):
 * a condition, an `or` or `and` group, or a `via` hop. At most four levels deep (entity refuses).
 */
export type ScopeNode<R = unknown> = ScopeCondition<R> | ScopeOr<R> | ScopeAnd<R> | ScopeVia<R>;

/**
 * Every node must hold — the top level is a conjunction, as the chain's `where` is. `[]` is "every
 * row" (an admin), which is not the same as a policy with no scope: that one hands NOTHING down and
 * its read stays the JS rule over whatever was read.
 *
 * `or` and `via`, decided (2026-11, reversing the AND-only decision of earlier that month): apps
 * whose visibility is a disjunction over a graph — the author, OR a friend, OR public, minus a block
 * set — over-fetched a feed and ORed in JS, which is the short page `scope` exists to end. The
 * whole scope still compiles to ONE statement (`@ultimat3/entity`'s `andWhereNode`). Where a source
 * cannot take a tree — the live matcher's flat shape, an in-memory `from()` over a `via` — the read
 * is refused (`X_QUERY_SCOPE_UNCOMPOSABLE`), never served unscoped.
 *
 * Called only for an actor the policy's own gate admitted: a caller refused before the read never
 * reaches it. Pure and synchronous, like a predicate — it runs once per read, not once per row.
 */
export type PolicyScope<R = unknown> = (actor: Actor | null) => readonly ScopeNode<R>[];

/** Policies `scoped()` built: that scope is over the WHOLE rule, whatever its clauses carry. */
const whole = new WeakSet<object>();

/**
 * `policy`, deciding exactly as before, carrying `scope` beside it: one definition, two projections
 * (axiom 2). The scope must admit what the rule admits; a scope that disagrees with its rule on the
 * exercise seed is a finding, never a silent short page.
 *
 * `and()` over a scoped clause keeps its scope: every clause must hold, so every scope must. `or`
 * and `not` carry none of a child's: a clause's scope is not the scope of the whole, and a guess
 * there would hide rows the rule admits. Scope the outermost policy, over the whole rule; a read
 * whose rule drops one this way says so once (`SCOPE_DISCARDED`).
 *
 * ```ts
 * export const seePost = scoped(postRule, (actor) =>
 *   actor === null
 *     ? [{ column: 'audience', op: 'eq', value: 'public' }]
 *     : [{ column: 'orgId', op: 'eq', value: actor.orgId }],
 * );
 * ```
 */
export const scoped = <I = unknown, R = unknown>(
  policy: Policy<I, R>,
  scope: PolicyScope<R>,
): Policy<I, R> => {
  const carrying: Policy<I, R> = {
    kind: policy.kind,
    label: policy.label,
    permissions: policy.permissions,
    children: policy.children,
    run: (args, recorder, depth) => policy.run(args, recorder, depth),
    // Checked against `R` where it is written; stored as the untyped shape `Policy` holds, which
    // a generic `R` cannot be proven to fit (`ScopeColumn<R>` is deferred until `R` is known).
    scope: scope as PolicyScope,
  };
  whole.add(carrying);
  markWrapped(carrying, policy);
  // The before-input gate answers for the scoped policy exactly as for the one it wraps.
  return markPreInput(carrying, (args, recorder, depth) =>
    preInputRun(policy, args, recorder, depth),
  );
};

/**
 * The where a read composes for `actor`, closed and frozen at every depth (`closedNode`), or
 * `undefined` when the policy declares no scope. What `@ultimat3/query` calls — never `policy.scope`
 * directly, so neither can be skipped. `reader` names who asks, for the two warnings this may log.
 */
export const policyScope = <I = unknown, R = unknown>(
  policy: Policy<I, R>,
  actor: Actor | null,
  reader?: string,
): readonly ScopeNode[] | undefined => {
  warnDiscarded(policy, reader);
  if (policy.scope === undefined) return undefined;
  const say = (column: string): void => sayUnequal(policy, column, reader);
  return Object.freeze(policy.scope(actor).map((node) => closedNode(node, say)));
};

/** The fields the walks below read, so every `Policy<I, R>` satisfies it. */
interface ScopedTree {
  readonly kind: PolicyKind;
  readonly label: string;
  readonly permissions: readonly Permission[];
  readonly children: readonly ScopedTree[];
  readonly scope?: PolicyScope | undefined;
}

/**
 * What `and()` hands down: every clause's scope, one after the other. The top level of a scope is a
 * conjunction, so joining them says what the rule says: all of them hold. `undefined` with none.
 */
export const conjoined = (clauses: readonly ScopedTree[]): PolicyScope | undefined =>
  clauses.some((clause) => clause.scope !== undefined)
    ? (actor) => clauses.flatMap((clause) => clause.scope?.(actor) ?? [])
    : undefined;

/** One of the two log messages this writes: a subscriber matches `log.record`'s `message` against it. */
export const SCOPE_DISCARDED = 'policy.scope_discarded';

/** The other one: a scope asked for the rows whose column differs from a value the caller lacks, and got them. */
export const SCOPE_NO_VALUE = 'policy.scope_no_value';

/** Policies already said to compare with nothing, so a public page says it once. */
let unequal = new WeakSet<object>();

/**
 * Said for `neq` alone, once per policy: `authorId is not actor?.id` answers a signed-out visitor with every
 * row that has an author. Meant or not, the next major answers none, as every other operator does.
 */
const sayUnequal = (policy: ScopedTree, column: string, reader: string | undefined): void => {
  if (unequal.has(policy)) return;
  unequal.add(policy);
  const named = /^[A-Za-z_$][\w$]*$/.test(column) ? `'${column}'` : "'<column>'";
  logger.warn(SCOPE_NO_VALUE, {
    rule: policy.label,
    ...(reader === undefined ? {} : { reader }),
    column,
    cause: `the scope of ${policy.label} asks for the rows whose ${column} differs from undefined, a value this caller does not have, so it admits every row whose ${column} is not empty; the next major admits none`,
    // Never a guess at what is compared: `actor.id` pasted where `actor.orgId` stood answers other rows.
    fix: `[value === undefined ? { column: ${named}, op: 'is-not-null' } : { column: ${named}, op: 'neq', value }]   # value: what the scope compares ${column} to now, kept as it is. The rows it admits today, asked for by name; { column: ${named}, op: 'in', value: [] } in the first arm admits none`,
  });
};

/** A clause that drops a scope, and the one to scope for it: the topmost `or()`/`not()` over it. */
interface Dropped {
  readonly clause: ScopedTree;
  readonly place: ScopedTree;
}

/**
 * Every `or()`/`not()` clause a child hands a scope to, at any depth not covered by `scoped()`. One
 * above it is handed none, and so has dropped none, but would drop what this one is given.
 */
const discarding = (policy: ScopedTree, above?: ScopedTree): readonly Dropped[] => {
  if (whole.has(policy)) return [];
  const drops = policy.kind === 'or' || policy.kind === 'not';
  const place = above ?? (drops ? policy : undefined);
  const own =
    drops && place !== undefined && policy.children.some((child) => child.scope !== undefined)
      ? [{ clause: policy, place }]
      : [];
  return [...own, ...policy.children.flatMap((child) => discarding(child, place))];
};

/** Policies already walked, so a read pays for the walk once. */
let walked = new WeakSet<object>();
/**
 * Clauses already warned about, by the clause itself: a label is only permission names, so two rules
 * may share one and each lose a scope of its own.
 */
let warned = new WeakSet<object>();

/** Test seam: the next discarded scope, and the next `neq` with no value, of every rule warns again. */
export const resetScopeWarnings = (): void => {
  walked = new WeakSet();
  warned = new WeakSet();
  unequal = new WeakSet();
};

/**
 * Said when a read asks for the scope, never when the rule is built: a rule no read uses hands
 * nothing down to anyone. Refusing it is a break, so it waits for a major.
 */
const warnDiscarded = (policy: ScopedTree, reader: string | undefined): void => {
  if (walked.has(policy)) return;
  walked.add(policy);
  for (const { clause, place } of discarding(policy)) {
    if (warned.has(clause)) continue;
    warned.add(clause);
    sayDiscarded(clause, reader, place, policy);
  }
};

/**
 * `place` is the clause to scope. Under an `and()` it is scoped where it stands: `and()` hands its scope
 * down beside the others, and scoping the whole rule would put one scope in the place of them all.
 */
const sayDiscarded = (
  clause: ScopedTree,
  reader: string | undefined,
  place: ScopedTree,
  root: ScopedTree,
): void => {
  const read = reader === undefined ? 'a read under it' : `the read "${reader}" under it`;
  logger.warn(SCOPE_DISCARDED, {
    rule: clause.label,
    ...(reader === undefined ? {} : { reader }),
    cause: `${clause.label} is built over a scoped() clause and ${clause.kind}() hands no scope down, so ${read} is not narrowed by that scope`,
    fix:
      place === root
        ? `${scopedFix(place)}   # rule is ${place.label}, and actorHas is @ultimat3/policy's: scope the outermost policy, over the whole rule, and answer [] (every row) for whoever a clause admits to all`
        : `${scopedCall(place)}   # rule is ${place.label}, and actorHas is @ultimat3/policy's: put this in its place inside ${root.label}, whose and() goes on handing down every other scope beside it, and answer [] (every row) for whoever a clause of it admits to all`,
  });
};
