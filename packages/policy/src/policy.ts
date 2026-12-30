// A policy is a pure function of (input, actor, row, ctx). Purity is what lets the same
// object be evaluated in an HTTP request, a job, a live query and an MCP tool without
// any of them re-implementing the rule — one authz system, never two.
import type { Ctx } from '@ultimat3/core';
import { emptyClauseList } from './errors';
import { actorHas } from './grant-index';
import { isNonAnswer, nonAnswerDenial } from './non-answer';
import {
  assertPermission,
  type KnownPermission,
  type Permission,
  permissionSetDeclared,
} from './permissions';
import { markPreInput, type PreInputRun, preInputRun } from './pre-input-brand';
import type { Actor } from './roles';
import { isAboutRow } from './row-error';
import { conjoined, type PolicyScope } from './scope';
import { markClause, markPublic } from './scope-fix';

export type PolicyDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string; readonly code: string };

export const ALLOWED: PolicyDecision = { allowed: true };

export const denied = (reason: string, code = 'X_FORBIDDEN'): PolicyDecision => ({
  allowed: false,
  reason,
  code,
});

/**
 * The one shape every predicate sees, on every surface. An input-level rule reads `input`,
 * a row-level rule reads `row`, and neither has to know which surface called it.
 */
export interface PolicyArgs<I = unknown, R = unknown> {
  readonly input: I;
  readonly actor: Actor | null;
  /**
   * The already-loaded row a row-level rule decides about; `null` when the rule decides on
   * input alone.
   *
   * Required and nullable rather than optional, deliberately. An optional `row?: R` lets the
   * two shapes drift apart again: a surface that forgets to pass it still typechecks, so a
   * row rule reading `args.row` silently sees `undefined` and denies (or worse, allows) for
   * the wrong reason. `R | null` forces every caller to say which case it is, and makes
   * "no row here" a value the predicate can branch on instead of an absence it must guess at.
   * This is the field that used to be smuggled inside `input` by the realtime row gate.
   */
  readonly row: R | null;
  readonly ctx?: Ctx;
}

export type PolicyPredicate<I, R = unknown> = (args: PolicyArgs<I, R>) => boolean | PolicyDecision;

/**
 * What a `canActor()` predicate sees: `PolicyArgs` narrowed to who is asking. No `input`, no
 * `row` — reading either is a type error, and at run time the object handed over has neither key.
 * `actor` is never `null`: the permission check refused a null actor before the predicate ran.
 */
export interface ActorPolicyArgs {
  readonly actor: Actor;
  readonly ctx?: Ctx;
}

export type ActorPredicate = (args: ActorPolicyArgs) => boolean | PolicyDecision;

export type PolicyKind = 'permission' | 'allow' | 'deny' | 'and' | 'or' | 'not' | 'signed-in';

export interface TraceEntry {
  readonly label: string;
  readonly kind: PolicyKind;
  readonly depth: number;
  readonly allowed: boolean;
  readonly reason: string | null;
  readonly code: string | null;
}

export type Recorder = (entry: TraceEntry) => void;

/** `R` is defaulted so `Policy<Input>` keeps meaning "decides on input, any row or none". */
export interface Policy<I = unknown, R = unknown> {
  readonly kind: PolicyKind;
  /** Stable, human-readable, safe to log: shown in traces and denial reasons. */
  readonly label: string;
  readonly permissions: readonly Permission[];
  readonly children: readonly Policy<I, R>[];
  run(args: PolicyArgs<I, R>, record?: Recorder, depth?: number): PolicyDecision;
  /**
   * The rule's SQL projection, attached by `scoped()` (`scope.ts`) and read through `policyScope`.
   * `and()` carries its clauses' own, joined; `or()` and `not()` carry none. Absent, a read hands
   * nothing down. Typed
   * over the row where it is WRITTEN (`scoped`), stored untyped here: a field typed by `R` would
   * make `Policy<I, Post>` unassignable to `Policy<I, Post | null>`, which every surface relies on.
   */
  readonly scope?: PolicyScope | undefined;
}

export const record = (
  recorder: Recorder | undefined,
  policy: { kind: PolicyKind; label: string },
  depth: number,
  decision: PolicyDecision,
): PolicyDecision => {
  recorder?.({
    label: policy.label,
    kind: policy.kind,
    depth,
    allowed: decision.allowed,
    reason: decision.allowed ? null : decision.reason,
    code: decision.allowed ? null : decision.code,
  });
  return decision;
};

/**
 * A value that IS a decision, by its shape and nothing looser: `allowed` exactly `true`, or
 * exactly `false` with the reason and code a denial carries. `{ allowed: 'yes' }` is not one —
 * read as a decision it was truthy, and every surface took it for ALLOWED.
 */
export const isDecision = (value: unknown): value is PolicyDecision => {
  if (typeof value !== 'object' || value === null) return false;
  const { allowed, reason, code } = value as Readonly<Record<string, unknown>>;
  return (
    allowed === true ||
    (allowed === false && typeof reason === 'string' && typeof code === 'string')
  );
};

/**
 * `true` allows. Everything that is not `true` and not a decision DENIES: a predicate is typed
 * `boolean | PolicyDecision`, but a JS caller, an `as` and a forgotten `return` all hand back
 * something else, and passing it through made `decision.allowed` a bare `TypeError` out of `run`.
 * That denial is marked (`non-answer.ts`), because no combinator may invert it.
 */
const asDecision = (result: unknown, label: string): PolicyDecision => {
  if (result === true) return ALLOWED;
  if (isDecision(result)) return result;
  if (result === false) return denied(`${label} predicate returned false`);
  return nonAnswerDenial(
    label,
    result,
    `${label} predicate returned neither a boolean nor a decision`,
  );
};

/**
 * One policy's decision, held to the shape. `Policy` is an interface, so an app may hand over a
 * `run` this package never built: a Promise or `{ allowed: 'yes' }` out of it is no decision either.
 */
export const decisionOf = <I, R>(
  policy: Policy<I, R>,
  args: PolicyArgs<I, R>,
  recorder: Recorder | undefined,
  depth?: number,
): PolicyDecision => {
  const decision: unknown = policy.run(args, recorder, depth);
  if (isDecision(decision)) return decision;
  return nonAnswerDenial(policy.label, decision, `${policy.label} run() returned no decision`);
};

/** Which predicate a permission clause carries — and so what it may read. */
type ClausePredicate<I, R> =
  | { readonly reads: 'input'; readonly predicate: PolicyPredicate<I, R> }
  | { readonly reads: 'actor'; readonly predicate: ActorPredicate };

/** The permission check's answer: a refusal, or the actor it let through — never null. */
type Gated =
  | { readonly refused: PolicyDecision; readonly actor?: never }
  | { readonly refused?: never; readonly actor: Actor };

/** Built field by field: the object an actor-only predicate gets has no `input` or `row` key. */
const actorArgs = (actor: Actor, ctx: Ctx | undefined): ActorPolicyArgs =>
  ctx === undefined ? { actor } : { actor, ctx };

/**
 * The one permission clause `can()` and `canActor()` both build: the same kind, label, permission
 * check and recording, so a reader of the tree cannot tell them apart and the combinators treat
 * them identically. Only the predicate's reach differs, and with it when the clause is decided.
 */
const permissionClause = <I, R>(
  permission: KnownPermission,
  clause: ClausePredicate<I, R> | undefined,
): Policy<I, R> => {
  assertPermission(permission);
  const label = permission;
  // Built while no permission was declared — a rule at module scope imported ahead of the app's
  // permission module — the check above had nothing to check against and let the name through.
  // So it is made again at the first decision after the declared set becomes nonempty (an empty
  // `definePermissions([])` does not count): a name that set lacks is `X_PERMISSION_UNKNOWN` there,
  // never a deny for every actor with no reason given. Decisions before that stay unchecked.
  let vetted = permissionSetDeclared();
  const vet = (): void => {
    if (vetted || !permissionSetDeclared()) return;
    assertPermission(permission);
    vetted = true;
  };
  // The actor half of the rule, on its own: it reads nothing the caller sent, which is what lets
  // the before-input gate (`pre-input.ts`) refuse a caller who may never call this before their
  // payload is parsed — and a 403 then says nothing about the input schema.
  const gate = (actor: Actor | null): Gated => {
    vet();
    if (actor === null) return { refused: denied(`no actor for ${label}`, 'X_UNAUTHENTICATED') };
    if (!actorHas(actor, permission as Permission))
      return { refused: denied(`actor lacks ${label}`) };
    return { actor };
  };
  const policy: Policy<I, R> = {
    kind: 'permission',
    label,
    permissions: [permission as Permission],
    children: [],
    run(args, recorder, depth = 0) {
      const gated = gate(args.actor);
      if (gated.refused !== undefined) return record(recorder, this, depth, gated.refused);
      if (clause === undefined) return record(recorder, this, depth, ALLOWED);
      const result =
        clause.reads === 'input'
          ? clause.predicate(args)
          : clause.predicate(actorArgs(gated.actor, args.ctx));
      return record(recorder, this, depth, asDecision(result, label));
    },
  };
  markClause(policy, clause?.reads);
  return markPreInput(policy, (args, recorder, depth) => {
    const gated = gate(args.actor);
    if (gated.refused !== undefined) return record(recorder, policy, depth, gated.refused);
    if (clause === undefined) return record(recorder, policy, depth, ALLOWED);
    // A `can()` predicate reads the input (or the row), so the clause is undecided until then.
    if (clause.reads === 'input') return undefined;
    let decision: PolicyDecision;
    try {
      // Read into a PLAIN decision here: a returned object's `allowed`, `reason` or `code` may be a
      // getter, and one that throws must land in this catch, not in `record()` below it.
      const read = asDecision(clause.predicate(actorArgs(gated.actor, args.ctx)), label);
      if (read.allowed) decision = ALLOWED;
      // Kept as it is: a copy would lose the mark, and `not()` would invert it.
      else decision = isNonAnswer(read) ? read : denied(read.reason, read.code);
    } catch {
      // Not swallowed: undecided, so the full evaluation runs the predicate again and its throw
      // propagates THERE — only if that evaluation reaches this clause. Throwing here would turn
      // `and(denies, canActor(throws))`, a 403 after the parse, into a 500 before it.
      return undefined;
    }
    return record(recorder, policy, depth, decision);
  });
};

/**
 * The blessed constructor. The permission is checked first and the optional
 * predicate second, so a denial reason distinguishes "you may never do this" from
 * "you may, but not to this row" — an agent can act on the difference.
 */
export const can = <I = unknown, R = unknown>(
  permission: KnownPermission,
  predicate?: PolicyPredicate<I, R>,
): Policy<I, R> =>
  permissionClause<I, R>(
    permission,
    predicate === undefined ? undefined : { reads: 'input', predicate },
  );

/**
 * `can()` whose predicate reads only the actor (and ctx) — declared in its type, so the
 * before-input gate (`decideBeforeInput`) runs it and its exact `denied(…)`, code and reason, is
 * the answer before the payload is parsed. Same kind, label, permission check and combinator
 * semantics as `can(p, pred)`; only the time of decision moves. Synchronous, like every predicate.
 */
export const canActor = <I = unknown, R = unknown>(
  permission: KnownPermission,
  predicate: ActorPredicate,
): Policy<I, R> => permissionClause<I, R>(permission, { reads: 'actor', predicate });

/** Explicitly public. Saying so is required; forgetting a policy is a build error. */
export const allow = <I = unknown, R = unknown>(label = 'allow'): Policy<I, R> => {
  const policy: Policy<I, R> = {
    kind: 'allow',
    label,
    permissions: [],
    children: [],
    run(_args, recorder, depth = 0) {
      return record(recorder, this, depth, ALLOWED);
    },
  };
  markPublic(policy);
  return markPreInput(policy, (_args, recorder, depth) => record(recorder, policy, depth, ALLOWED));
};

export const deny = <I = unknown, R = unknown>(
  reason: string,
  code = 'X_FORBIDDEN',
): Policy<I, R> => {
  const policy: Policy<I, R> = {
    kind: 'deny',
    label: `deny(${reason})`,
    permissions: [],
    children: [],
    run(_args, recorder, depth = 0) {
      return record(recorder, this, depth, denied(reason, code));
    },
  };
  return markPreInput(policy, (_args, recorder, depth) =>
    record(recorder, policy, depth, denied(reason, code)),
  );
};

/**
 * Every permission a policy tree references, deduped and sorted. This is the list a compliance
 * report has to read: `label` renders a composite as `and(post:publish, org:administer)`, which
 * is a sentence, not a permission — matching a grant against it reports every non-trivial rule's
 * permissions as unenforced.
 *
 * A `not()` clause contributes its inner permissions too. The grant still decides the outcome,
 * so "nothing references this permission" would be the false statement, not this one.
 */
export const policyPermissions = <I = unknown, R = unknown>(
  policy: Policy<I, R>,
): readonly Permission[] => policy.permissions;

/**
 * The capability a policy names, for manifests, OpenAPI metadata and the `/_x` dashboard — a
 * DISPLAY label. What a report MATCHES on is `policyPermissions`; this is the sentence beside it.
 */
export const policyCapability = <I = unknown, R = unknown>(policy: Policy<I, R>): string =>
  policy.label;

const flatten = (children: readonly { readonly permissions: readonly Permission[] }[]) =>
  [...new Set(children.flatMap((child) => child.permissions))].sort();

// Combinators hand `args` to every child untouched — `row` included. A clause that rewrote
// the args would be the second authz shape all over again.
const combined = <I, R>(
  kind: PolicyKind,
  label: string,
  children: readonly Policy<I, R>[],
  decide: (args: PolicyArgs<I, R>, recorder: Recorder | undefined, depth: number) => PolicyDecision,
  pre: PreInputRun,
  scope?: PolicyScope,
): Policy<I, R> => {
  const policy: Policy<I, R> = {
    kind,
    label,
    permissions: flatten(children),
    children,
    ...(scope === undefined ? {} : { scope }),
    run(args, recorder, depth = 0) {
      return record(recorder, this, depth, decide(args, recorder, depth + 1));
    },
  };
  return markPreInput(policy, (args, recorder, depth) => {
    const decision = pre(args, recorder, depth + 1);
    return decision === undefined ? undefined : record(recorder, policy, depth, decision);
  });
};

/**
 * First denial wins, and its reason is the reason — short-circuit, left to right.
 *
 * An EMPTY clause list is refused here rather than answered: the loop below finds nothing to deny
 * and returns ALLOWED, so `and(...requiredCaps.map(can))` over a list that filtered to nothing is
 * a policy that admits an anonymous caller on every surface. `allow('public')` is how that is said
 * on purpose. The rest parameter stays a rest parameter — a required first argument would make the
 * spread that produces this bug a type error AND make every legitimate spread one too.
 */
export const and = <I, R = unknown>(...policies: readonly Policy<I, R>[]): Policy<I, R> => {
  if (policies.length === 0) throw emptyClauseList('and');
  return combined(
    'and',
    `and(${policies.map((policy) => policy.label).join(', ')})`,
    policies,
    (args, recorder, depth) => {
      for (const policy of policies) {
        const decision = decisionOf(policy, args, recorder, depth);
        if (!decision.allowed) return decision;
      }
      return ALLOWED;
    },
    // Any clause that denies whatever the input is denies the conjunction whatever the input is —
    // even past an undecided clause to its left, whose own verdict could only add a denial. Except a
    // non-answer: `not()` inverts the "no" that clause may give and never this, so which of the two
    // the conjunction reports waits for the full evaluation.
    (args, recorder, depth) => {
      let undecided = false;
      for (const policy of policies) {
        const decision = preInputRun(policy, args, recorder, depth);
        if (decision === undefined) undecided = true;
        else if (!decision.allowed)
          return undecided && isNonAnswer(decision) ? undefined : decision;
      }
      return undecided ? undefined : ALLOWED;
    },
    conjoined(policies),
  );
};

/** A denial that states no fact about this actor's grants, so `not()` must not read it as a "no". */
const undecidable = (decision: PolicyDecision): boolean =>
  !decision.allowed && (decision.code === 'X_UNAUTHENTICATED' || isNonAnswer(decision));

/**
 * The denial a disjunction reports: the LAST one, unless an earlier clause was `undecidable` — that
 * one is kept, and `X_UNAUTHENTICATED` over a predicate that gave no answer.
 */
const reportedDenial = (held: PolicyDecision, next: PolicyDecision): PolicyDecision => {
  if (!undecidable(held)) return next;
  if (!undecidable(next)) return held;
  return isNonAnswer(next) ? held : next;
};

/**
 * First allowance wins; if none allow, the LAST denial is reported — **except** that a denial
 * carrying `X_UNAUTHENTICATED`, or one from a predicate that gave no answer, outranks one that
 * does not.
 *
 * That exception is what makes `not()`'s rule below true of a TREE rather than only of a direct
 * `can()` child. `not(or(can('order:internal'), deny('read-only mode')))` allowed `actor: null`:
 * the `can` clause raised `X_UNAUTHENTICATED`, `deny`'s `X_FORBIDDEN` overwrote it as the last
 * denial, and `not()` had nothing left to recognise, so it inverted a decision that was made
 * because there was no actor. It is also the more accurate code on its own terms — a clause that
 * could not be decided without an actor makes "authenticate and retry" a real instruction, which
 * a 403 is not.
 *
 * `and` needs no such rule: it short-circuits, so the denial it reports IS the deciding one and
 * every clause after it went unevaluated.
 *
 * A clause that THROWS did not say no, so the others are still asked: one that allows decides, as it
 * would written first. If none does, a throw is raised: "could not say" is not a denial. The first
 * that is not about the row (`isAboutRow`), which would be so of every row, else the first.
 *
 * An empty clause list is refused for the reason `and`'s is — see `emptyClauseList`.
 */
export const or = <I, R = unknown>(...policies: readonly Policy<I, R>[]): Policy<I, R> => {
  if (policies.length === 0) throw emptyClauseList('or');
  return combined(
    'or',
    `or(${policies.map((policy) => policy.label).join(', ')})`,
    policies,
    (args, recorder, depth) => {
      let denial: PolicyDecision = denied('no clause allowed this actor');
      let threw: { readonly error: unknown } | undefined;
      for (const policy of policies) {
        try {
          const decision = decisionOf(policy, args, recorder, depth);
          if (decision.allowed) return ALLOWED;
          denial = reportedDenial(denial, decision);
        } catch (error) {
          if (threw && (!isAboutRow(threw.error) || isAboutRow(error))) continue;
          threw = { error };
        }
      }
      if (threw !== undefined) throw threw.error;
      return denial;
    },
    // Decided only when some clause allows, or every clause denies; one undecided clause could
    // still allow, so the disjunction waits for the input.
    (args, recorder, depth) => {
      let denial: PolicyDecision = denied('no clause allowed this actor');
      let undecided = false;
      for (const policy of policies) {
        const decision = preInputRun(policy, args, recorder, depth);
        if (decision === undefined) {
          undecided = true;
          continue;
        }
        if (decision.allowed) return ALLOWED;
        denial = reportedDenial(denial, decision);
      }
      return undecided ? undefined : denial;
    },
  );
};

/**
 * Inverts a decision about an actor's grants — and only that.
 *
 * `X_UNAUTHENTICATED` is propagated, never inverted. "There is no actor" is not a fact about
 * this actor's permissions, so flipping it makes `not(can('order:internal'))` read as *allow
 * everyone who is not internal, anonymous callers first*. That is how a "public unless internal"
 * route becomes a public internal route: the mistake is invisible in `and(can(…), not(can(…)))`
 * because the first clause carries the authentication, and it ships the moment someone simplifies.
 *
 * A predicate that gave no answer (a Promise, a forgotten `return`, `1`) is propagated for the same
 * reason: `not(can('post:read', async ({ row }) => row.banned))` let every banned actor in.
 */
export const not = <I, R = unknown>(policy: Policy<I, R>): Policy<I, R> => {
  const invert = (decision: PolicyDecision): PolicyDecision => {
    if (decision.allowed) return denied(`not(${policy.label}) — inner clause allowed`);
    return undecidable(decision) ? decision : ALLOWED;
  };
  return combined(
    'not',
    `not(${policy.label})`,
    [policy],
    (args, recorder, depth) => invert(decisionOf(policy, args, recorder, depth)),
    (args, recorder, depth) => {
      const decision = preInputRun(policy, args, recorder, depth);
      return decision === undefined ? undefined : invert(decision);
    },
  );
};
