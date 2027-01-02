// Single responsibility: an account's authenticator set (`confirmTotpEnrolment`) and taken off
// (`removeTotpEnrolment`) by its owner. A code of the one in use proves who is asking, a first code the new
// phone, and only the session that showed them goes on: every other one ends with the write.

import {
  type Actor,
  backoffDelay,
  isUltimateError,
  logger,
  type SealKeySource,
} from '@ultimat3/core';
import { currentTx, isRetryableState } from '@ultimat3/db';
import type { AuthSession, AuthUser, SessionSwap } from './adapter';
import { insistedOn, noteOpened, standsAfter, tellOf, watched } from './after-commit';
import type { Auth, LoginResult } from './auth';
import { AuthError, sessionUnknown } from './errors';
import { generateRecoveryCodes, verifyTotp } from './mfa';
import { actorOf, owesFactor } from './mfa-enrolment';
import { sealedTotpSecret } from './mfa-secret';
import { provePassword } from './password-proof';
import {
  hasAuthenticator,
  holdsCode,
  presentedAs,
  proveSecondFactor,
  recoveryHashOf,
  sameAccount,
  sameFactor,
} from './second-factor';
import {
  newSession,
  remainingMaxAgeSeconds,
  replacing,
  sessionCookie,
  sessionExpiry,
} from './session';
import {
  assertOneStep,
  currentCodeOwed,
  type FactorChangeKind,
  freshSignInOwed,
} from './totp-enrolment-refusals';

/**
 * How long a sign-in is recent enough to add the first authenticator on. Long enough to fetch an app and scan
 * the code; a cookie lifted later than that is worth no phone.
 */
export const RECENT_SIGN_IN_MS = 15 * 60_000;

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
  /**
   * Where the account has none and this sign-in is older than `RECENT_SIGN_IN_MS`: the password. Not read
   * otherwise. Somebody with no password signs in again.
   */
  readonly currentPassword?: string | undefined;
  /** The caller's address: a wrong `currentCode` or password counts against it, as one at a sign-in does. */
  readonly ip?: string | null | undefined;
}

/** What `login()` answers, for the session that goes on: send `cookie`, the old one is dead. */
export interface ConfirmedTotpEnrolment extends LoginResult {
  /** Shown ONCE. Any code made before this is gone with the authenticator it was for. */
  readonly recoveryCodes: readonly string[];
}

/**
 * The secret stored, new recovery codes with it, this session rotated to one that has shown its second
 * factor, and every other session of the account ended, in one step of the adapter's. `null` when the code
 * does not match the secret, or was spent, or the authenticator it was to replace was taken off meanwhile:
 * nothing changed, no recovery code is gone, ask for the next one. Of two calls at once the first to write counts, and the other is refused like one with no `currentCode`.
 *
 * Refused `X_UNAUTHENTICATED` for a caller with no sign-in session of their own (an api key, somebody
 * impersonating), and `X_MFA_REQUIRED` where the account has an authenticator and `currentCode` is not its
 * code: a session may be older than the authenticator and opened with the password alone, and `mfaSatisfied`
 * says that nothing was owed then, not that this one was shown. The same code where it has none, and the
 * sign-in is not recent and `currentPassword` is not the password: `meta.field` says which of the two to ask
 * for, `null` for a sign-in. Guesses lock the account (`X_ACCOUNT_LOCKED`).
 */
export async function confirmTotpEnrolment(
  auth: Auth,
  { actor, secret, code, currentCode, currentPassword, ip }: ConfirmTotpEnrolmentInput,
  keys: SealKeySource = {},
): Promise<ConfirmedTotpEnrolment | null> {
  assertOneStep(auth.adapter);
  const { user, session } = await ownSession(auth, actor);
  const shown = given(currentCode);
  const password = given(currentPassword);
  // By the sign-in: a rotation gives a session a new id and the birth it had.
  const recent = auth.clock.now().getTime() - session.createdAt.getTime() < RECENT_SIGN_IN_MS;
  if (hasAuthenticator(user)) {
    if (shown === null) throw currentCodeOwed('missing');
  } else if (!recent && (password === null || user.passwordHash === null)) {
    throw freshSignInOwed(user, 'missing');
  }
  // Sealed before anything ends: no master key, or no secret, is refused with the sessions intact.
  const mfaSecret = await sealedTotpSecret(secret, keys, 'confirmTotpEnrolment');
  const now = auth.clock.now();
  const verdict = verifyTotp({ secret, code: presentedAs(code), at: now });
  if (!verdict.ok || verdict.step === null) return null;
  const { step } = verdict;
  if (hasAuthenticator(user) && shown !== null) {
    // After the new code is checked, so a typo there spends neither the current one nor a recovery code. That
    // one goes with the write, which may still be refused or fail, and the last of them opens nothing twice.
    const guess = await proveSecondFactor(auth, user, shown, { ...keys, ip }, { newStep: step });
    if (guess === 'rejected') throw currentCodeOwed('rejected');
    if (guess === 'spent') return null;
  } else {
    if (!recent && !(await provePassword(auth, user, password ?? '', ip ?? null))) {
      throw freshSignInOwed(user, 'rejected');
    }
    if ((await auth.totpReplay.claim(user.id, step, now)) !== true) return null;
  }

  const recovery = generateRecoveryCodes();
  const next = { mfaSecret, recoveryCodeHashes: recovery.hashes };
  const spends = (hasAuthenticator(user) && shown !== null && recoveryHashOf(shown)) || undefined;
  const done = await carriedOn(auth, { user, session, next, spends });
  return done && { ...done, recoveryCodes: recovery.codes };
}

export interface RemoveTotpEnrolmentInput {
  /** Who is asking, off the request: `ctx.actor`. Never an id a form posted. */
  readonly actor: Actor;
  /** The six digits the authenticator shows, or one recovery code where the phone is lost. */
  readonly currentCode: string;
  /** The caller's address: a wrong code counts against it, as one at a sign-in does. */
  readonly ip?: string | null | undefined;
}

/**
 * The secret and the recovery codes cleared, this session rotated and every other one of the account ended, in one
 * step of the adapter's. What it answers is for the session that goes on: send `cookie`, the old one is dead.
 * `null` for an account that has no authenticator: nothing changed.
 *
 * Refused as `confirmTotpEnrolment` refuses a replacement: `X_MFA_REQUIRED` without a code of the authenticator, or
 * with a wrong or spent one, `X_UNAUTHENTICATED` for a caller with no sign-in session of their own. `X_MFA_REQUIRED`
 * too where the account changed before each of its writes: nothing is taken off, and they try again. Somebody
 * `mfa.requiredFor` names may take theirs off, and is held back like anybody it names who has none
 * (`owesMfaEnrolment`).
 */
export async function removeTotpEnrolment(
  auth: Auth,
  { actor, currentCode, ip }: RemoveTotpEnrolmentInput,
  keys: SealKeySource = {},
): Promise<LoginResult | null> {
  const { user, session } = await ownSession(auth, actor);
  if (!hasAuthenticator(user)) return null;
  assertOneStep(auth.adapter);
  const shown = given(currentCode);
  if (shown === null) throw currentCodeOwed('missing', 'remove');
  const next = { mfaSecret: null, recoveryCodeHashes: [] };
  // The app's rule, which may throw: asked before a code is spent.
  const owes = await owesFactor(auth.mfa, { ...user, ...next });
  // A recovery code goes with the write, which may still be refused or fail.
  if ((await proveSecondFactor(auth, user, shown, { ...keys, ip }, {})) !== 'proven') {
    throw currentCodeOwed('rejected', 'remove');
  }
  const spends = recoveryHashOf(shown) ?? undefined;
  return await carriedOn(auth, { user, session, next, spends, owes });
}

interface FactorChange {
  /** The account as this call read it, and the session that proved itself. */
  readonly user: AuthUser;
  readonly session: AuthSession;
  readonly next: Pick<AuthUser, 'mfaSecret' | 'recoveryCodeHashes'>;
  readonly spends: string | undefined;
  /** The app's rule about `user` once this is written: it asks for an authenticator, and then there is none. */
  readonly owes?: boolean;
}

/** How often the rule is asked again about an account that changed meanwhile, before the change is refused. */
const JUDGED_AGAIN = 3;

/** The write, and what `login()` answers for the session that goes on over it. `null` as `notStored` has it. */
async function carriedOn(
  auth: Auth,
  { user, session, next, spends, owes = false }: FactorChange,
  again = JUDGED_AGAIN,
): Promise<LoginResult | null> {
  const { adapter } = auth;
  assertOneStep(adapter);
  // Once more: what it was asked for may have waited its turn, and the write gives this session a new life.
  if (!isLive(auth, session)) throw sessionUnknown();
  // Stored by the write below and by nothing else. Satisfied as a sign-in says it: nothing is owed.
  const issued = newSession(auth.sessions, replacing(session, { mfaSatisfied: !owes }));
  // The rule was asked before the write, which a failure of it leaves undone. So every write, the last one too,
  // is held to the very account it was asked about: a role may have come meanwhile. With a secret nothing is asked.
  const ruled = next.mfaSecret === null && auth.mfa.requiredFor !== undefined;
  const judged = ruled ? user : undefined;
  // One step for all of it: the phone and its codes, this session under its new id, the end of every other.
  // Over the authenticator this call read and no other, so of two at once the first wins and the second is told.
  const goesOn: SessionSwap = { from: session.id, to: issued.session, spends, judged };
  const { answer: stored, held } = await watched(() =>
    unlessBrokenOff(() => adapter.replaceSecondFactor(user.id, user.mfaSecret, next, goesOn)),
  );
  if (stored === null) {
    const why = await notStored(auth, { user, next, spends, judged });
    if (why === null) return null;
    if (why instanceof AuthError) throw why;
    if (again === 0) throw currentCodeOwed('changed', 'remove');
    const now = { user: why, session, next, spends };
    return await carriedOn(
      auth,
      { ...now, owes: await owesFactor(auth.mfa, { ...why, ...next }) },
      again - 1,
    );
  }
  // A sign-in of the same transaction looks again after its commit, on the password alone: not at this one.
  standsAfter(user.id, null);
  noteOpened(issued.session);
  // Said once it is so, and of nobody whose write was refused or taken back. That every other one is over comes first: a
  // listener slow to move what hangs off this one would leave time for a sign-in with the new authenticator,
  // and what that one opened is not over. So it is said of the id everything here still hangs on.
  const [userId, from] = [user.id, session.id];
  await insistedOn({ kind: 'ended-for-user', userId, keepSessionId: from }, held);
  await tellOf({ kind: 'rotated', userId, from, to: issued.session.id }, held);
  // The same decision for the actor. An adapter that does not know `judged` writes over an account that changed:
  // then the rule is asked about what was written, as it is on the next request.
  const asJudged = !ruled || sameAccount(stored, { ...user, ...next });
  return {
    actor: actorOf(stored, issued.session, asJudged ? owes : await owesSince(auth, stored)),
    session: issued.session,
    token: issued.token,
    // By the clock now: a listener may have taken its time.
    cookie: sessionCookie(issued.token, auth.sessions.policy, {
      maxAgeSeconds: remainingMaxAgeSeconds(issued.session, auth.clock.now()),
    }),
  };
}

/**
 * The rule, asked about what is written already. One that fails holds the person back, as the next request may not:
 * thrown, it would keep the cookie of the only session they have left.
 */
async function owesSince({ mfa }: Auth, stored: AuthUser): Promise<boolean> {
  try {
    return await owesFactor(mfa, stored);
  } catch (error) {
    logger.error('auth.mfa.rule_failed_after_write', {
      userId: stored.id,
      // The code alone: a store's own words may carry what was asked of it.
      code: isUltimateError(error) ? error.code : undefined,
      fix: 'defineAuth({ mfa: { requiredFor } })   // it threw for this account, which is held back until it is asked again',
    });
    return true;
  }
}

/** What a page posted, `null` for an empty field. */
const given = (posted: string | undefined): string | null =>
  typeof posted === 'string' && posted.trim() !== '' ? posted : null;

/**
 * `write`, asked again where Postgres broke it off to end a deadlock: it is undone whole then, so it is the
 * same claim once more. Never inside a transaction, which is lost with it and its owner's to run again, and
 * for no other failure: after a lost answer it may be written, and asked again it would find itself in its way.
 */
async function unlessBrokenOff<T>(write: () => Promise<T>): Promise<T> {
  const again = currentTx() === undefined ? 2 : 0;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await write();
    } catch (thrown) {
      if (attempt === again || !isRetryableState(thrown)) throw thrown;
      await Bun.sleep(backoffDelay({ attempt: attempt + 1, base: 10, max: 100, jitter: 'full' }));
    }
  }
}

/**
 * Why the write found nothing to write over: another authenticator, a code used since, a session ended since.
 * `null` where the one it was to replace was taken off: there is no current code to ask for any more, and the
 * next code of the new phone is judged as a first authenticator's is. The account as it is now, where it is no
 * longer the one that was `judged`, and nothing else stands in the way.
 */
async function notStored(
  { adapter }: Auth,
  { user: read, next, spends, judged }: Omit<FactorChange, 'session'> & Pick<SessionSwap, 'judged'>,
): Promise<AuthError | AuthUser | null> {
  const change: FactorChangeKind = next.mfaSecret === null ? 'remove' : 'replace';
  const now = await adapter.findUserById(read.id);
  if (now === null) return sessionUnknown();
  if (now.mfaSecret === null && read.mfaSecret !== null) {
    // Taken off by `removeTotpEnrolment`, which ended this session with every other one.
    return change === 'remove' ? sessionUnknown() : null;
  }
  if (!sameFactor(now.mfaSecret, read.mfaSecret)) return currentCodeOwed('overtaken', change);
  if (spends !== undefined && !holdsCode(now, spends)) return currentCodeOwed('rejected', change);
  return judged === undefined || sameAccount(now, judged) ? sessionUnknown() : now;
}

/** Neither clock has run out: a request in flight may carry a session that ended since it was let in. */
function isLive({ sessions, clock }: Auth, session: AuthSession): boolean {
  const { absoluteExpired, idleExpired } = sessionExpiry(session, sessions.policy, clock.now());
  return !absoluteExpired && !idleExpired;
}

/** The live session this actor signed in with, and its account. One refusal for every way there is none. */
async function ownSession(
  auth: Auth,
  actor: Actor,
): Promise<{ readonly user: AuthUser; readonly session: AuthSession }> {
  if (actor.sessionId === undefined || actor.onBehalfOf !== undefined) throw sessionUnknown();
  const session = await auth.adapter.getSession(actor.sessionId);
  if (session === null || session.userId !== actor.id || !isLive(auth, session)) {
    throw sessionUnknown();
  }
  const user = await auth.adapter.findUserById(session.userId);
  if (user === null || user.disabledAt !== null) throw sessionUnknown();
  return { user, session };
}
