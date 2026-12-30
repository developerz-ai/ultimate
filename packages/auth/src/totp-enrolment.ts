// Single responsibility: `confirmTotpEnrolment`, the last step of adding or replacing an authenticator.
// The first code proves the new phone, a code of the one in use that its owner is asking, and only the
// session that showed them goes on: every other one was opened with less than this account now asks for.

import { type Actor, type SealKeySource, timingSafeEqual } from '@ultimat3/core';
import type { AuthSession, AuthUser } from './adapter';
import { sweepAfterCommit } from './after-commit';
import type { Auth, LoginResult } from './auth';
import { AuthError, sessionUnknown } from './errors';
import { generateRecoveryCodes, recoveryCodeHash, verifyTotp } from './mfa';
import { sealedTotpSecret } from './mfa-secret';
import { resolveActor } from './policy-bridge';
import { hasAuthenticator, proveSecondFactor, writeSecondFactor } from './second-factor';
import {
  type IssuedSession,
  remainingMaxAgeSeconds,
  rotateSession,
  sessionCookie,
} from './session';
import { endUserSessions } from './session-events';

export interface ConfirmTotpEnrolmentInput {
  /** Who is asking, off the request: `ctx.actor`. Never an id a form posted. */
  readonly actor: Actor;
  /** The secret `enrolTotp` answered, as the page held it. */
  readonly secret: string;
  /** The six digits the authenticator shows for it. */
  readonly code: string;
  /**
   * Where the account already has an authenticator: the six digits THAT one shows, or one recovery code
   * where the phone is lost. Not read where there is none.
   */
  readonly currentCode?: string | undefined;
  /** The caller's address: a wrong `currentCode` counts against it, as a wrong code at a sign-in does. */
  readonly ip?: string | null | undefined;
}

/** What `login()` answers, for the session that goes on: send `cookie`, the old one is dead. */
export interface ConfirmedTotpEnrolment extends LoginResult {
  /** Shown ONCE. Any code made before this is gone with the authenticator it was for. */
  readonly recoveryCodes: readonly string[];
  readonly sessionsRevoked: number;
}

/**
 * The secret stored, new recovery codes with it, this session rotated to one that has shown its second
 * factor, and every other session of the account ended. `null` when the code does not match the secret,
 * or was spent: nothing changed, no recovery code is gone, ask for the next one. Of two calls at once the
 * first to write counts, and the other is refused like one with no `currentCode`.
 *
 * Refused `X_UNAUTHENTICATED` for a caller with no sign-in session of their own (an api key, somebody
 * impersonating), and `X_MFA_REQUIRED` where the account has an authenticator and `currentCode` is not its
 * code: a session may be older than the authenticator and opened with the password alone, and `mfaSatisfied`
 * says that nothing was owed then, not that this one was shown. Guesses lock the account (`X_ACCOUNT_LOCKED`).
 */
export async function confirmTotpEnrolment(
  auth: Auth,
  { actor, secret, code, currentCode, ip }: ConfirmTotpEnrolmentInput,
  keys: SealKeySource = {},
): Promise<ConfirmedTotpEnrolment | null> {
  const { user, session } = await ownSession(auth, actor);
  const shown = typeof currentCode === 'string' && currentCode.trim() !== '' ? currentCode : null;
  if (hasAuthenticator(user) && shown === null) throw currentCodeOwed('missing');
  // Sealed before anything ends: no master key, or no secret, is refused with the sessions intact.
  const mfaSecret = await sealedTotpSecret(secret, keys, 'confirmTotpEnrolment');
  const now = auth.clock.now();
  const verdict = verifyTotp({ secret, code: code.replaceAll(' ', ''), at: now });
  if (!verdict.ok || verdict.step === null) return null;
  const { step } = verdict;
  if (hasAuthenticator(user) && shown !== null) {
    // After the new code is checked, so a typo there spends neither the current one nor a recovery code.
    const guess = await proveSecondFactor(auth, user, shown, { ...keys, ip, newStep: step });
    if (guess === 'rejected') throw currentCodeOwed('rejected');
    if (guess === 'spent') return null;
  } else if ((await auth.totpReplay.claim(user.id, step, now)) !== true) return null;

  const { adapter } = auth;
  const recovery = generateRecoveryCodes();
  // The write is the claim, over the authenticator this call read and no other: of two at once the first
  // wins, and the second is told, with nothing of the first one's touched. The account before the sessions,
  // as a password change takes them, so two transactions wait for each other here and never in a ring.
  const next = { mfaSecret, recoveryCodeHashes: recovery.hashes };
  const stored = await writeSecondFactor(auth, user.id, user.mfaSecret, next);
  if (stored === null) throw currentCodeOwed('overtaken');
  let issued: IssuedSession;
  let sessionsRevoked: number;
  try {
    // Refuses a session ended since it was read: a sign-out everywhere, or a password reset.
    issued = await rotateSession(auth.sessions, session, { mfaSatisfied: true });
    // A sign-in this does not find was written after the secret, and finds that (`openSignIn`).
    sessionsRevoked = await endUserSessions(adapter, user.id, issued.session.id);
  } catch (thrown) {
    // Whoever this session was ended for must not find its phone on the account. A recovery code stays spent.
    const used = recoveryCodeHash(shown ?? '');
    const recoveryCodeHashes = user.recoveryCodeHashes.filter(
      (hash) => !timingSafeEqual(hash, used),
    );
    const before = { mfaSecret: user.mfaSecret, recoveryCodeHashes };
    // What was thrown is what the caller has to hear. A store that is down, or a transaction already lost,
    // takes nothing back here; the transaction does that itself.
    await writeSecondFactor(auth, user.id, mfaSecret, before).catch(() => undefined);
    throw thrown;
  }
  // And whoever signed in while a transaction held all this back, on the account as it was.
  sweepAfterCommit(adapter, user.id, issued.session.id);
  return {
    actor: resolveActor({ kind: 'user', user: stored, session: issued.session }),
    session: issued.session,
    token: issued.token,
    cookie: sessionCookie(issued.token, auth.sessions.policy, {
      maxAgeSeconds: remainingMaxAgeSeconds(issued.session, now),
    }),
    recoveryCodes: recovery.codes,
    sessionsRevoked,
  };
}

/** One code for all, so a page asks for the field either way; which it was is in the cause. */
const OWED = {
  missing:
    'this account already has an authenticator, and replacing it takes a code of that one: a session may be older than the authenticator, and never have shown one',
  rejected:
    'this account already has an authenticator, and currentCode is not a code of it, or one already used',
  overtaken:
    'another authenticator was set on this account while this call was under way, and replacing that one takes a code of it: nothing this call was given was stored',
} as const;

const currentCodeOwed = (why: keyof typeof OWED): AuthError =>
  new AuthError({
    code: 'X_MFA_REQUIRED',
    cause: OWED[why],
    fix: 'await confirmTotpEnrolment(auth, { actor, secret, code, currentCode })   // currentCode: what the authenticator in use shows now, or one recovery code where the phone is lost',
    callerFix:
      'enter the code your current authenticator app shows now, or one of your recovery codes if you no longer have it',
    meta: { field: 'currentCode' },
  });

/** The live session this actor signed in with, and its account. One refusal for every way there is none. */
async function ownSession(
  auth: Auth,
  actor: Actor,
): Promise<{ readonly user: AuthUser; readonly session: AuthSession }> {
  if (actor.sessionId === undefined || actor.onBehalfOf !== undefined) throw sessionUnknown();
  const session = await auth.adapter.getSession(actor.sessionId);
  if (session === null || session.userId !== actor.id) throw sessionUnknown();
  const user = await auth.adapter.findUserById(session.userId);
  if (user === null || user.disabledAt !== null) throw sessionUnknown();
  return { user, session };
}
