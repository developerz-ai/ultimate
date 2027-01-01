// Single responsibility: who must have a second factor and has none yet. The app's rule
// (`defineAuth({ mfa: { requiredFor } })`) is asked wherever a signed-in user's actor is built, and
// whoever it names gets one that may enrol and nothing else: no grant, and no new way in.

import type { Actor } from '@ultimat3/core';
import { tryUseContext } from '@ultimat3/core';
import type { AuthSession, AuthUser } from './adapter';
import type { AuthMfaPolicy } from './auth';
import { AuthError } from './errors';
import { type PolicyActor, resolveActor } from './policy-bridge';
import { markedAs, refuseOldCookie } from './session-grace';

/**
 * Whether this person must have an authenticator: everybody, whoever holds a role, whoever's org has
 * switched it on. Business convention, so the app's (axiom 8). Asked only of somebody who has none, at
 * each sign-in and on every request after it: answer from the row, or from something cached. Only
 * `false` lets them past.
 */
export type MfaRequiredFor = (user: AuthUser) => boolean | Promise<boolean>;

/** `requiredFor: true` out of JavaScript or JSON, where the type cannot say it: refused at `defineAuth`. */
export const mfaRequiredForInvalid = (): AuthError =>
  new AuthError({
    code: 'X_CONFIG_INVALID',
    cause:
      'defineAuth({ mfa: { requiredFor } }) is not a function, so there is nobody to ask who must have an authenticator',
    fix: "defineAuth({ mfa: { requiredFor: (user) => user.roles.includes('<role>') } })   // or () => true for everybody",
    meta: { option: 'mfa.requiredFor' },
  });

/** The rule names this person and they have no authenticator. A rule that throws is the caller's to hear. */
export async function owesFactor(mfa: AuthMfaPolicy, user: AuthUser): Promise<boolean> {
  if (user.mfaSecret !== null || mfa.requiredFor === undefined) return false;
  return (await mfa.requiredFor(user)) !== false;
}

/** An own key and not a fact: an app declares its facts, and a copy of the actor keeps both. */
interface OwingActor extends Actor {
  readonly mfaEnrolmentOwed?: unknown;
}

/**
 * The actor of a signed-in user, `owes` being `owesFactor`'s answer. One who owes holds no role,
 * permission or scope: every permission denies them, and `owesMfaEnrolment(actor)` is how the app knows
 * to send them to its enrolment page.
 */
export function actorOf(user: AuthUser, session: AuthSession, owes: boolean): PolicyActor {
  const actor = markedAs(resolveActor({ kind: 'user', user, session }), session);
  if (!owes) return actor;
  const held: PolicyActor & OwingActor = {
    ...actor,
    roles: [],
    permissions: [],
    scopes: [],
    mfaEnrolmentOwed: true,
  };
  return held;
}

/** Whether this actor is held back until they add an authenticator: send them to the page that does. */
export function owesMfaEnrolment(actor: Actor | null | undefined): boolean {
  const marked: OwingActor | null | undefined = actor;
  return marked?.mfaEnrolmentOwed === true;
}

/** Another way in, asked for by somebody held back: it would open later, with no code ever shown. */
export const mfaEnrolmentOwed = (): AuthError =>
  new AuthError({
    code: 'X_FORBIDDEN',
    cause:
      'this account must add an authenticator first: a passkey, an api key or a grant made before it would let its holder in later without one',
    fix: 'await confirmTotpEnrolment(auth, { actor, secret, code })   // on the page owesMfaEnrolment(actor) sends them to; then this call again',
    callerFix: 'add an authenticator app to your account, then try again',
  });

/**
 * What every call of this package that mints a credential asks first: is the caller of this request held
 * back, or let in by a cookie that is over in seconds? By the request's own actor, so an operator who issues a
 * key for somebody is not refused, and a script outside any request has no caller to ask about.
 */
export function refuseHeldActor(): void {
  refuseOldCookie();
  if (owesMfaEnrolment(tryUseContext()?.actor)) throw mfaEnrolmentOwed();
}
