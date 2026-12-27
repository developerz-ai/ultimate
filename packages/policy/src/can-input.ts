// Single responsibility: `canInput()`, a permission whose predicate decides on what was asked for and on
// nothing that is read. Declared in its type, so a live read knows that no row can change the answer.

import type { Ctx } from '@ultimat3/core';
import type { KnownPermission } from './permissions';
import type { Policy, PolicyDecision } from './policy';
import { can } from './policy';
import type { Actor } from './roles';
import { markRowless } from './scope-fix';

/**
 * What a `canInput()` predicate sees: who is asking, and the parsed input. No `row`: reading it is a type
 * error, and at run time the object handed over has no such key. `actor` is never `null`: the permission
 * check refused a null actor before the predicate ran.
 */
export interface InputPolicyArgs<I> {
  readonly actor: Actor;
  readonly input: I;
  readonly ctx?: Ctx;
}

export type InputPredicate<I> = (args: InputPolicyArgs<I>) => boolean | PolicyDecision;

/**
 * `can()` whose predicate reads the actor and the input, never a row: "the org in the URL is mine". Same
 * kind, label, permission check and denial. What it buys is on a `live: true` read: a `can()` predicate may
 * look at the row, so such a read asks it about each one and cuts a page from its whole window. A rule none
 * of whose parts is handed one, and that is under no `scoped()`, is asked for the read alone.
 */
export const canInput = <I = unknown, R = unknown>(
  permission: KnownPermission,
  predicate: InputPredicate<I>,
): Policy<I, R> =>
  markRowless(
    can<I, R>(permission, ({ actor, input, ctx }) =>
      actor === null
        ? false
        : predicate(ctx === undefined ? { actor, input } : { actor, input, ctx }),
    ),
  );
