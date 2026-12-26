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
  guardQueryBeforeInput,
  inLiveScope,
  type QueryPolicy,
  type QuerySubject,
  queryRowAdmitted,
  type ReadRelation,
  type RowTally,
} from '@ultimat3/query';
import type { JsonValue, LiveRow } from './json';
import { liveTenantOf } from './live-tenant';

export interface GateOptions {
  /** Query name, for the denial reason and the policy trace. */
  readonly query: string;
  readonly ctx: Ctx;
  /**
   * The input a client sent as the query parses it, which is what its rule reads over HTTP: defaults
   * filled in, values coerced. Omitted, a gate of an app's own hands the rule the input as sent.
   */
  readonly parse?: (input: JsonValue) => unknown;
  /**
   * What the window over this input reads: a scope's conditions compare by its declared kinds.
   * Omitted, as by a gate of an app's own, two values compare by what they are.
   */
  readonly window?: (input: JsonValue) => GateWindow | Promise<GateWindow>;
}

/** The shared window a scope is asked over. */
export interface GateWindow {
  readonly relation: ReadRelation;
  /**
   * The `.limit()` of a tenant's window, while the last read filled it: rows of a subscriber's may then
   * be past its end.
   */
  readonly cutAt?: (tenant: string | null) => number | undefined;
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
    // In the order HTTP asks: who may not subscribe whatever they send is told that, and nothing of
    // what the query takes.
    const { row: _none, input: _sent, ...asker } = subjectOf(options, args.actor, args.input, null);
    guardQueryBeforeInput(policy, asker, 'live');
    const input = await parsedInput(options, args.input);
    // No row exists yet at subscribe time; `null` says so rather than leaving the predicate
    // to infer it from an absent field.
    const subject = { ...asker, input, row: null };
    guardQuery(policy, subject, 'live');
    // After the rule: what the window reads is worked out for nobody who may not subscribe to it.
    if (policy.scope !== undefined) {
      assertLiveScope(policy, subject, (await options.window?.(args.input))?.relation);
    }
  };
}

const parsedInput = async (options: GateOptions, sent: JsonValue): Promise<unknown> =>
  options.parse === undefined ? sent : await options.parse(sent);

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
  row: object,
  { relation, cutAt }: GateWindow,
): boolean {
  try {
    return inLiveScope(policy, subject, row, relation, cutAt?.(liveTenantOf(subject.actor)));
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
export function talliedRowGate<R extends object = LiveRow>(
  policy: QueryPolicy,
  options: GateOptions,
): (args: { actor: Actor | null; row: R; input: JsonValue; tally?: RowTally }) => Promise<boolean> {
  const undeclared: GateWindow = {
    relation: { name: options.query, kindOf: () => undefined, isCompound: () => false },
  };
  return async (args) => {
    if (policy.scope !== undefined) {
      const window = (await options.window?.(args.input)) ?? undeclared;
      const subject = { query: options.query, actor: args.actor };
      if (!rowInScope(policy, subject, args.row, window)) return false;
    }
    const input = await parsedInput(options, args.input);
    const subject = subjectOf(options, args.actor, input, args.row);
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
