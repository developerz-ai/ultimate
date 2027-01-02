// Single responsibility: the second leg of a sign-in. The first leg ends in `X_MFA_REQUIRED`
// carrying a sealed, short-lived challenge; `completeMfa` opens it, meters the code against the
// same buckets a password guess spends, and only then mints the session.

import {
  isJsonObject,
  isUltimateError,
  openText,
  randomHex,
  type SealKeySource,
  seal,
  timingSafeEqual,
} from '@ultimat3/core';
import type { Auth, LoginResult } from './auth';
import { type AuthError, mfaChallengeInvalid, mfaCodeRejected, mfaRequired } from './errors';
import { keepOnlyIf, passwordHashOf } from './password-proof';
import { resolveActor } from './policy-bridge';
import { hasAuthenticator, proveSecondFactor, sameFactor } from './second-factor';
import { createSession, refuseEnded, signInCookie } from './session';
import { sha256Hex } from './tokens';

/** Bound into the seal's tag: a value sealed for anything else does not open as a challenge. */
export const MFA_CHALLENGE_PURPOSE = 'auth:mfa-challenge';

/** Long enough to unlock a phone and read six digits; short enough that a lifted one is stale. */
export const MFA_CHALLENGE_TTL_MS = 5 * 60 * 1000;

interface MfaChallenge {
  readonly userId: string;
  /** Makes two challenges for one user at one instant different values. */
  readonly nonce: string;
  readonly expiresAtMs: number;
  /**
   * `passwordDigest` of every hash the account's password had when this was opened, whichever door
   * opened it: a password change ends every challenge, as it ends every session. Absent from one the
   * previous release sealed, which is five minutes old at most and finishes as it did there.
   */
  readonly passwords?: readonly string[] | undefined;
  /** When the session this finishes must end; absent, the policy alone says. */
  readonly sessionEndsAtMs?: number | undefined;
}

/**
 * What a challenge says of the password: the SHA-256 of its stored hash, never that hash. `null` is no
 * password.
 */
const passwordDigest = (hash: string | null): string => sha256Hex(hash ?? '');

const isDigests = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((one) => typeof one === 'string');

export interface MfaChallengeOptions {
  /**
   * The stored hash the first leg was proven against, and the stronger one of the same password if it
   * stored one: the refusal this makes is a throw, and a transaction around it takes that hash back.
   * Omitted, the row is read: right for a first leg that proved no password, and for one that did only
   * when nothing can have changed it since.
   */
  readonly passwordHashes?: readonly (string | null)[] | undefined;
  /**
   * The end the first leg's identity provider set for the session (`VerifiedIdentity.sessionEndsAt`).
   * Sealed in, because the session is minted by the second leg, which knows nothing else of the first.
   */
  readonly sessionEndsAt?: Date | undefined;
}

/**
 * The refusal `login()` and the OAuth path end their first leg with, carrying the challenge in
 * `meta.challenge`. Sealed under the app's master key (`x secrets init`), so it needs no table and
 * no second secret — and a deployment that enrols a second factor without one fails here, loudly,
 * with `X_SEAL_KEY_MISSING`. Where `sessionEndsAt` has passed it is refused instead (`refuseEnded`).
 */
export async function mfaChallengeRequired(
  auth: Auth,
  userId: string,
  keys: SealKeySource = {},
  { passwordHashes: proven, sessionEndsAt }: MfaChallengeOptions = {},
): Promise<AuthError> {
  // One made now would be over as it is handed out, and its page would ask for a code that opens nothing.
  refuseEnded(auth.sessions, sessionEndsAt);
  const held = proven ?? [(await auth.adapter.findUserById(userId))?.passwordHash ?? null];
  const sessionEndsAtMs = sessionEndsAt?.getTime();
  const expiresAtMs = auth.clock.now().getTime() + MFA_CHALLENGE_TTL_MS;
  const challenge: MfaChallenge = {
    userId,
    nonce: randomHex(16),
    // Never past the session it is for: finished later, it would mint one that is already over.
    expiresAtMs: Math.min(expiresAtMs, sessionEndsAtMs ?? expiresAtMs),
    passwords: [...new Set(held.map(passwordDigest))],
    ...(sessionEndsAtMs === undefined ? {} : { sessionEndsAtMs }),
  };
  return mfaRequired(
    await seal(JSON.stringify(challenge), { ...keys, purpose: MFA_CHALLENGE_PURPOSE }),
  );
}

/** A seal that would not open is a bad challenge; a missing master key is a broken deployment. */
const UNOPENABLE: ReadonlySet<string> = new Set(['X_SEAL_INVALID', 'X_SEAL_KEY_UNKNOWN']);

async function openChallenge(
  auth: Auth,
  token: unknown,
  keys: SealKeySource,
): Promise<MfaChallenge> {
  if (typeof token !== 'string' || token.length === 0) throw mfaChallengeInvalid();
  let parsed: unknown;
  try {
    parsed = JSON.parse(await openText(token, { ...keys, purpose: MFA_CHALLENGE_PURPOSE }));
  } catch (thrown) {
    if (isUltimateError(thrown) && !UNOPENABLE.has(thrown.code)) throw thrown;
    throw mfaChallengeInvalid();
  }
  if (!isJsonObject(parsed)) throw mfaChallengeInvalid();
  const { userId, nonce, expiresAtMs, passwords, sessionEndsAtMs } = parsed;
  if (typeof userId !== 'string' || typeof nonce !== 'string' || typeof expiresAtMs !== 'number') {
    throw mfaChallengeInvalid();
  }
  // The server's clock decides. `>=` on a number that is not one is false, so a NaN is refused
  // by asking the question the way round that fails closed.
  if (!(auth.clock.now().getTime() < expiresAtMs)) throw mfaChallengeInvalid();
  if (passwords !== undefined && !isDigests(passwords)) throw mfaChallengeInvalid();
  if (sessionEndsAtMs !== undefined && typeof sessionEndsAtMs !== 'number') {
    throw mfaChallengeInvalid();
  }
  return { userId, nonce, expiresAtMs, passwords, sessionEndsAtMs };
}

export interface CompleteMfaOptions extends SealKeySource {
  /** The caller's address: a wrong code counts against it, exactly as a wrong password does. */
  readonly ip?: string | null | undefined;
  readonly userAgent?: string | null | undefined;
}

/**
 * Finish a sign-in that stopped at `X_MFA_REQUIRED`: the challenge from `error.meta.challenge`
 * and either the six digits or one recovery code. Answers what `login()` answers.
 *
 * The guess is metered with the password's (`proveSecondFactor`), so six digits are worth `maxAttempts`
 * tries per window and no more, and a wrong code is followed by `X_ACCOUNT_LOCKED`. A code is good once.
 */
export async function completeMfa(
  auth: Auth,
  challengeToken: string,
  code: string,
  options: CompleteMfaOptions = {},
): Promise<LoginResult> {
  const challenge = await openChallenge(auth, challengeToken, options);
  const user = await auth.adapter.findUserById(challenge.userId);
  if (user === null || user.disabledAt !== null || !hasAuthenticator(user)) {
    throw mfaChallengeInvalid();
  }
  const held = passwordDigest(user.passwordHash);
  if (challenge.passwords?.some((one) => timingSafeEqual(one, held)) === false) {
    throw mfaChallengeInvalid();
  }

  const { sessionEndsAtMs } = challenge;
  const endsAt = sessionEndsAtMs === undefined ? undefined : new Date(sessionEndsAtMs);
  // Before a code is spent on a sign-in that is over, and again after it: neither opens a dead session.
  refuseEnded(auth.sessions, endsAt);
  if ((await proveSecondFactor(auth, user, code, options)) !== 'proven') throw mfaCodeRejected();
  refuseEnded(auth.sessions, endsAt);

  const issued = await createSession(auth.sessions, {
    userId: user.id,
    ip: options.ip ?? null,
    userAgent: options.userAgent,
    mfaSatisfied: true,
    absoluteExpiresAt: endsAt,
  });
  // After the session, for the reason `openSignIn` asks there: a reset may have landed since the read, or
  // the owner put another authenticator in the place of the one this code was of.
  await keepOnlyIf(auth, issued, async () => {
    const row = await auth.adapter.findUserById(user.id);
    const now = passwordHashOf(row);
    const same = now !== undefined && timingSafeEqual(passwordDigest(now), held);
    if (!same || row === null || !sameFactor(row.mfaSecret, user.mfaSecret)) {
      throw mfaChallengeInvalid();
    }
    refuseEnded(auth.sessions, endsAt);
  });
  return {
    actor: resolveActor({ kind: 'user', user, session: issued.session }),
    session: issued.session,
    token: issued.token,
    cookie: signInCookie(issued, auth.sessions, endsAt),
  };
}
