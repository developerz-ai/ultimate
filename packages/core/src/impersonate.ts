// Single responsibility: acting as another actor, on the record. `withChildContext({ actor })` is
// the mechanism; this is the ONE door through it, because a swap with no reason and no origin is
// indistinguishable in an audit trail from the customer doing it themselves.

import { type Actor, actorLabel, actorOrigin } from './actor';
import { assert } from './assert';
import { asyncContext } from './async-context';
import { useContext, withChildContext } from './context';
import { currentSpan } from './telemetry';

// The same lazily-opened seam `context.ts` uses. Its `run()` cannot be reached in a runtime with
// no async context: `impersonate()` calls `useContext()` first, and that throws `X_NO_CONTEXT`
// there — so no second refusal is written here for symmetry's sake.
// `label` is the actor the swap installed: a scope opened inside one may hold another.
const impersonation = asyncContext<{ readonly reason: string; readonly label: string }>(
  'the impersonation reason',
);

/**
 * Run `fn` as `actor`, recording who asked and why.
 *
 * ```ts
 * await impersonate(customer, 'ticket 4821: reproduce the failed refund', async () => { … });
 * ```
 *
 * Three properties, none optional. **The original actor is preserved** — stamped onto the child as
 * `onBehalfOf`, so every log line, span and `actorLabel()` inside renders `support:eng-7→user:…`
 * and a refund issued here can never read as the customer's. Nested, it is the FIRST actor of the
 * chain at every depth, and the one in between is on the inner `impersonation` line. **The reason is required and
 * non-blank** because it *is* the mechanism: a swap with no argument is a pragma, and the next
 * reader cannot tell a support session from a bug. **There must be a context** — outside one there
 * is no original actor to preserve, so there is nothing to impersonate *from*, and
 * `withChildContext` says so with `X_NO_CONTEXT`.
 *
 * Same template as `@ultimat3/entity`'s `crossTenant()`, deliberately: two escapes from the
 * framework's default posture should not be two different-looking things.
 */
export function impersonate<T>(actor: Actor, reason: string, fn: () => T): T {
  assert(
    reason.trim() !== '',
    'impersonate() was given a blank reason, so the identity swap it performs carries no argument',
    "pass why one actor is acting as another: impersonate(customer, 'ticket 4821: reproduce the failed refund', fn)",
  );
  const parent = useContext();
  // The actor another impersonation installed is an identity being WORN, and stamping it recorded the
  // borrowed one as the real person: the origin it carries goes on. On any other actor `onBehalfOf`
  // says whom an agent works for, and the one who starts this swap is the agent.
  const worn =
    impersonation.get()?.label === actorLabel(parent.actor) ? parent.actor.onBehalfOf : undefined;
  const onBehalfOf = worn ?? actorOrigin(parent.actor);
  const impersonated: Actor = Object.freeze({ ...actor, onBehalfOf });
  const label = actorLabel(impersonated);
  // The PARENT's logger, because the parent is who is performing this — and `warn`, not `info`,
  // because this is rare, always interesting, and an audit query that has to read info-level to
  // find it will be run at the wrong level during the one incident where it matters.
  parent.logger.warn('impersonation', { event: 'impersonation', actor: label, reason });
  currentSpan()?.addEvent('impersonation', {
    'actor.label': label,
    'impersonation.reason': reason,
  });
  return withChildContext({ actor: impersonated }, () => impersonation.run({ reason, label }, fn));
}

/**
 * The innermost enclosing reason, or `undefined` outside every scope — which is every request in
 * an app where nobody is impersonating. Read by an audit sink, and by nothing else.
 */
export function impersonationReason(): string | undefined {
  return impersonation.get()?.reason;
}

/** Is the caller acting as somebody else right now? */
export function isImpersonating(): boolean {
  return impersonation.get() !== undefined;
}
