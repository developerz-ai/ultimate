// Compile-time pins for what `canActor()`'s and `canInput()`'s predicates may read. Source, not a `.test.ts`, on
// purpose: `tsconfig.json` excludes `src/**/*.test.ts`, so `tsc -b` never reads a test file and a
// claim written there can never fail. Nothing here emits or is imported — a regression is a build
// error in the `typecheck` step.

import type { InputPolicyArgs } from './can-input';
import type { ActorPolicyArgs, ActorPredicate, PolicyKind } from './policy';
import type { Actor } from './roles';

/** Fails to compile when `T` is anything but `true`. The whole mechanism. */
type Assert<T extends true> = T;

type Equals<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/**
 * An actor-only predicate reads `actor` and `ctx`, and nothing else: no `input`, no `row`. That is
 * what lets `decideBeforeInput` run it before the parse and answer for every input.
 */
export type _ActorArgsReadOnlyActorAndCtx = Assert<Equals<keyof ActorPolicyArgs, 'actor' | 'ctx'>>;

/** Never `null`: the permission check refused a null actor before the predicate ran. */
export type _ActorArgsActorIsNeverNull = Assert<Equals<ActorPolicyArgs['actor'], Actor>>;

/** The predicate's one parameter is that shape, so destructuring `input` is a type error too. */
export type _ActorPredicateTakesActorArgs = Assert<
  Equals<Parameters<ActorPredicate>, [args: ActorPolicyArgs]>
>;

/** An app may handle every kind by name, in a `Record<PolicyKind, …>`: one more is a major's break. */
export type _PolicyKindGainsNoMember = Assert<
  Equals<PolicyKind, 'permission' | 'allow' | 'deny' | 'and' | 'or' | 'not'>
>;

/** An input predicate is given no `row`: no row can change its answer. */
export type _InputArgsReadNoRow = Assert<
  Equals<keyof InputPolicyArgs<unknown>, 'actor' | 'input' | 'ctx'>
>;
export type _InputArgsActorIsNeverNull = Assert<Equals<InputPolicyArgs<unknown>['actor'], Actor>>;
