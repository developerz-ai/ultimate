// The single seam between realtime and authz. It goes through `@ultimat3/query`'s `guardQuery`,
// which is itself the only point of contact with `@ultimat3/policy` — one authz system, never two,
// and realtime does not get its own opinion about what a decision means.
//
// The row gate turns a denial into "not visible" instead of an error: a row that fails an actor's
// policy is dropped, never sent. That is the rule from the live-query pipeline, implemented once, and
// the question is `@ultimat3/query`'s `queryRowAdmitted`, the one HTTP asks: a row the rule throws on
// is dropped as well, and its error reported. What is no row's — a scope that could not be computed, a
// subscribe whose rule threw, an error about the actor or the process — raises, because "denied" and
// "undecided" are different facts.
// Both gates decide in the SUBSCRIBER's context: `ctx.actor` is who asked, as it is over HTTP.

import { type Actor, anonymousActor, type Ctx, ctxOf, isUltimateError } from '@ultimat3/core';
import {
  assertLiveScope,
  guardQuery,
  inLiveScope,
  type QueryPolicy,
  type QuerySubject,
  queryRowAdmitted,
  type ReadRelation,
  type RowTally,
} from '@ultimat3/query';
import type { JsonValue, LiveRow } from './json';

export interface GateOptions {
  /** Query name, for the denial reason and the policy trace. */
  readonly query: string;
  readonly ctx: Ctx;
  /**
   * What the window over this input reads: a scope's conditions compare by its declared kinds.
   * Omitted, as by a gate of an app's own, two values compare by what they are.
   */
  readonly relation?: (input: JsonValue) => ReadRelation | Promise<ReadRelation>;
}

/**
 * Subscribe-time gate for `LiveQueryDefinition.authorize`. Throws the policy's denial error, then
 * `X_QUERY_SCOPE_UNCOMPOSABLE` for an actor whose scope no row can be asked about, an `or`/`via` tree
 * or a condition on a whole money or an array: the window is shared, so it is built with no scope, and
 * such a one is refused rather than left out of what is served.
 */
export function authorizeWithPolicy(
  policy: QueryPolicy,
  options: GateOptions,
): (args: { actor: Actor | null; input: JsonValue }) => Promise<void> {
  return async (args) => {
    // No row exists yet at subscribe time; `null` says so rather than leaving the predicate
    // to infer it from an absent field.
    const subject = subjectOf(options, args.actor, args.input, null);
    guardQuery(policy, subject, 'live');
    // After the rule: what the window reads is worked out for nobody who may not subscribe to it.
    if (policy.scope !== undefined) {
      assertLiveScope(policy, subject, await options.relation?.(args.input));
    }
  };
}

/** Whether an `authorize` refused the actor's SCOPE: no denial, and no failure that will pass. */
export const isScopeRefusal = (error: unknown): boolean =>
  isUltimateError(error) && error.code === 'X_QUERY_SCOPE_UNCOMPOSABLE';

/**
 * Whether this row meets the subscriber's scope: the window is shared, so it is built with none, and
 * what HTTP hands the database is asked here of each row. A refused scope admits no row: `authorize` refuses it
 * at subscribe, and a change delivered while a socket's new actor is still being decided
 * (`live-reauth.ts`) gets the same answer.
 */
function rowInScope(
  policy: QueryPolicy,
  subject: Pick<QuerySubject, 'query' | 'actor'>,
  row: LiveRow,
  relation: ReadRelation,
): boolean {
  try {
    return inLiveScope(policy, subject, row, relation);
  } catch (error) {
    // The app's own scope function may throw too, and that is a failure to report, not an answer.
    if (isScopeRefusal(error)) return false;
    throw error;
  }
}

/**
 * Row gate for `LiveQueryDefinition.visible`: the subscriber's scope, then the rule. Called once per
 * subscriber per row — never once per query. The row travels as `row`, the same field an HTTP or job
 * row rule reads: a predicate is written once as `({ actor, row }) => …` and works on every surface.
 */
export function visibleWithPolicy<R extends LiveRow = LiveRow>(
  policy: QueryPolicy,
  options: GateOptions,
): (args: { actor: Actor | null; row: R; input: JsonValue }) => Promise<boolean> {
  return talliedRowGate<R>(policy, options);
}

/**
 * The same gate with `subscriber-gate.ts`'s `tally`, which reads off it whether the rule answered about
 * any row. A row out of scope is not on it: the same read over HTTP never returns that one.
 */
export function talliedRowGate<R extends LiveRow = LiveRow>(
  policy: QueryPolicy,
  options: GateOptions,
): (args: { actor: Actor | null; row: R; input: JsonValue; tally?: RowTally }) => Promise<boolean> {
  const undeclared: ReadRelation = {
    name: options.query,
    kindOf: () => undefined,
    isCompound: () => false,
  };
  return async (args) => {
    if (policy.scope !== undefined) {
      const relation = (await options.relation?.(args.input)) ?? undeclared;
      const subject = { query: options.query, actor: args.actor };
      if (!rowInScope(policy, subject, args.row, relation)) return false;
    }
    const subject = subjectOf(options, args.actor, args.input, args.row);
    return queryRowAdmitted(policy, { ...subject, row: args.row }, 'live', args.tally);
  };
}

function subjectOf(
  options: GateOptions,
  actor: Actor | null,
  input: unknown,
  row: unknown,
): QuerySubject {
  // Anonymous is the anonymous actor, as over HTTP — never the node's own, which may be a system one.
  const ctx =
    actor === null ? subscriberContext(options.ctx, anonymousActor()) : ctxFor(options.ctx, actor);
  return { actor, input, row, ctx, query: options.query };
}

/**
 * Keyed by the actor OBJECT a socket holds — a re-auth puts a new one there — so no other actor
 * can be answered from it; a row gate runs per subscriber per row, and `ctxOf` builds services.
 */
const contexts = new WeakMap<Ctx, WeakMap<Actor, Ctx>>();

function ctxFor(node: Ctx, actor: Actor): Ctx {
  let byActor = contexts.get(node);
  if (byActor === undefined) {
    byActor = new WeakMap();
    contexts.set(node, byActor);
  }
  const known = byActor.get(actor);
  if (known !== undefined) return known;
  const made = subscriberContext(node, actor);
  byActor.set(actor, made);
  return made;
}

/** The node's context, re-made for one subscriber: same deploy, role and clock, their actor. */
export function subscriberContext(node: Ctx, actor: Actor): Ctx {
  return ctxOf({
    actor,
    role: node.role,
    buildId: node.buildId,
    clock: node.clock,
    locale: node.locale,
    tz: node.tz,
  });
}
