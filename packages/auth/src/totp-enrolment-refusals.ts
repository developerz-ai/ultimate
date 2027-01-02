// Single responsibility: what `confirmTotpEnrolment` and `removeTotpEnrolment` refuse with. Everything it wants one more proof for is
// ONE code, `X_MFA_REQUIRED`, and never `X_UNAUTHENTICATED`: that one says the session is over, so a browser is
// sent to sign in and a page drops what it holds, and this session is alive. `meta.field` is what to ask for.

import type { AuthAdapter, AuthUser } from './adapter';
import { sessionsElsewhere } from './after-commit';
import { AuthError } from './errors';

/** An adapter that cannot do it in one step would leave the old sessions good, or the old codes, on a crash. */
const oneStepMissing = (adapter: string): AuthError =>
  new AuthError({
    code: 'X_CONFIG_INVALID',
    cause: `the auth adapter "${adapter}" has no replaceSecondFactor, so a new authenticator and the end of the sessions opened without it cannot be written in one step`,
    fix: 'defineAuth({ adapter })   // give this adapter replaceSecondFactor: packages/auth/README.md, "Adapter seam", says what it must do in one step',
    meta: { option: 'adapter.replaceSecondFactor' },
  });

/** Reported as done, it would leave a session opened with the password alone live beside the authenticator. */
const oneStepInherited = (adapter: string, replaced: readonly string[]): AuthError =>
  new AuthError({
    code: 'X_CONFIG_INVALID',
    cause: `the auth adapter "${adapter}" replaces ${replaced.join(', ')} of the built-in it extends and inherits its replaceSecondFactor, which ends the built-in's own sessions and none of these`,
    fix: 'defineAuth({ adapter })   // write replaceSecondFactor on this adapter too: end its sessions, then call super: packages/auth/README.md, "Adapter seam"',
    meta: { option: 'adapter.replaceSecondFactor' },
  });

/** Asked before a code is spent or anything ends. */
export function assertOneStep(
  adapter: AuthAdapter,
): asserts adapter is AuthAdapter & Required<Pick<AuthAdapter, 'replaceSecondFactor'>> {
  if (adapter.replaceSecondFactor === undefined) throw oneStepMissing(adapter.name);
  const replaced = sessionsElsewhere(adapter);
  if (replaced.length > 0) throw oneStepInherited(adapter.name, replaced);
}

/** One code for all, so a page asks for the field either way; which it was is in the cause. */
const CODE_OWED = {
  missing:
    'this account already has an authenticator, and replacing or removing it takes a code of that one: a session may be older than the authenticator, and never have shown one',
  rejected:
    'this account already has an authenticator, and currentCode is not a code of it, or one already used',
  overtaken:
    'another authenticator was set on this account while this call was under way, and replacing or removing that one takes a code of it: nothing this call was given was stored',
  changed:
    'the account was changed by somebody else before each write of this call, and an authenticator comes off only the account that mfa.requiredFor was asked about: nothing was taken off, and no session ended',
} as const;

export type FactorChangeKind = 'replace' | 'remove';

export const currentCodeOwed = (
  why: keyof typeof CODE_OWED,
  change: FactorChangeKind = 'replace',
): AuthError =>
  new AuthError({
    code: 'X_MFA_REQUIRED',
    cause: CODE_OWED[why],
    fix:
      change === 'remove'
        ? 'await removeTotpEnrolment(auth, { actor, currentCode })   // currentCode: what the authenticator in use shows now, or one recovery code where the phone is lost'
        : 'await confirmTotpEnrolment(auth, { actor, secret, code, currentCode })   // currentCode: what the authenticator in use shows now, or one recovery code where the phone is lost',
    // The digits it was given are spent, a recovery code is not.
    callerFix:
      why === 'changed'
        ? 'your account was being changed at the same moment, so nothing was done: wait for the next code of your authenticator app, or use a recovery code, and try again'
        : 'enter the code your current authenticator app shows now, or one of your recovery codes if you no longer have it',
    meta: { field: 'currentCode' },
  });

const PASSWORD_OWED = {
  missing:
    'adding the first authenticator to an account takes a sign-in within the last 15 minutes, or the password: a session alone may be a cookie somebody lifted, and whoever adds the first phone locks the owner out',
  rejected: 'currentPassword is not the password of this account',
} as const;

/** `field: null` for somebody with no password: there is nothing to type, a new sign-in is the way. */
export const freshSignInOwed = (
  { passwordHash }: Pick<AuthUser, 'passwordHash'>,
  why: keyof typeof PASSWORD_OWED,
): AuthError =>
  new AuthError({
    code: 'X_MFA_REQUIRED',
    cause: PASSWORD_OWED[why],
    ...(passwordHash === null
      ? {
          fix: '// send them through your sign-in page and back here: this account has no password, and a sign-in within 15 minutes is enough',
          callerFix: 'sign in again, then come straight back to add your authenticator',
          meta: { field: null },
        }
      : {
          fix: 'await confirmTotpEnrolment(auth, { actor, secret, code, currentPassword })   // or have them sign in again: within 15 minutes of it no password is asked for',
          callerFix: 'enter your current password, or sign in again and come straight back',
          meta: { field: 'currentPassword' },
        }),
  });
