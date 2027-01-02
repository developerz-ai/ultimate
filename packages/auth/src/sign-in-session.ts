// Single responsibility: the session of a sign-in that owes no code, and whether it may stand. The account
// was read before it, so it is read again after it: an authenticator added or replaced in between, or the
// account disabled, ends the sessions it finds, and this one was not there to be found.

import type { AuthUser } from './adapter';
import type { Auth } from './auth';
import { sessionUnknown } from './errors';
import { mfaChallengeRequired } from './mfa-challenge';
import { actorOf, owesFactor } from './mfa-enrolment';
import { keepOnlyIf } from './password-proof';
import type { PolicyActor } from './policy-bridge';
import { sameFactor } from './second-factor';
import { createSession, type IssuedSession, refuseEnded } from './session';

export interface OpenSignInInput {
  readonly ip?: string | null | undefined;
  readonly userAgent?: string | null | undefined;
  /** An identity provider's end for the session (`VerifiedIdentity.sessionEndsAt`). */
  readonly sessionEndsAt?: Date | undefined;
  /** What the first leg was proven against (`MfaChallengeOptions`), for the challenge below. */
  readonly passwordHashes: readonly (string | null)[];
  /** Two factors in one gesture, a passkey: satisfied, also for somebody who owes an authenticator. */
  readonly twoFactors?: boolean | undefined;
  /** The account as it is now. By its id, unless the caller has a read of its own. */
  readonly again?: (() => Promise<AuthUser | null>) | undefined;
  /**
   * What else must still hold of that same row, asked first: a password is refused before a code is. Answers the
   * hash that password is proven against now: another sign-in may have stored a stronger one since.
   */
  readonly still?: ((now: AuthUser | null) => Promise<string>) | undefined;
}

export async function openSignIn(
  auth: Auth,
  user: AuthUser,
  input: OpenSignInInput,
): Promise<{ readonly issued: IssuedSession; readonly actor: PolicyActor }> {
  const { ip, userAgent, sessionEndsAt, passwordHashes, twoFactors = false } = input;
  const again = input.again ?? (() => auth.adapter.findUserById(user.id));
  // Before the session: a rule that throws leaves no row behind.
  const owes = await owesFactor(auth.mfa, user);
  refuseEnded(auth.sessions, sessionEndsAt);
  const issued = await createSession(auth.sessions, {
    userId: user.id,
    ip: ip ?? null,
    userAgent,
    // Said where the app's rule wants a factor, so nobody else's enrolment opens this session.
    mfaSatisfied: twoFactors || !owes,
    absoluteExpiresAt: sessionEndsAt,
  });
  // After the session and never before it. A reset, an enrolment, a disable: each writes the account and ends the
  // sessions it can see: one it did not see was written later, and finds here the row it left behind.
  await keepOnlyIf(auth, issued, async () => {
    const now = await again();
    const proven = await input.still?.(now);
    // Refused on its next request in any case, but one kept idle would be good again with the account.
    if (now === null || now.disabledAt !== null) throw sessionUnknown();
    // After every read above: the last moment before the cookie is made of what is left.
    refuseEnded(auth.sessions, sessionEndsAt);
    if (now.mfaSecret === null || sameFactor(now.mfaSecret, user.mfaSecret)) return;
    // Answered as a sign-in begun a moment later is: with the code still to show.
    const hashes = proven === undefined ? passwordHashes : [...passwordHashes, proven];
    throw await mfaChallengeRequired(auth, user.id, {}, { passwordHashes: hashes, sessionEndsAt });
  });
  return { issued, actor: actorOf(user, issued.session, owes) };
}
