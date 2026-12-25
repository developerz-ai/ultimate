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
import { openLoginAttempt } from './login-attempt';
import { recoveryCodeHash, TOTP_DIGITS, verifyTotp } from './mfa';
import { openTotpSecret } from './mfa-secret';
import { keepOnlyIf, passwordHashOf } from './password-proof';
import { resolveActor } from './policy-bridge';
import { accountKey } from './rate-limit';
import { createSession, sessionCookie } from './session';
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
}

/**
 * The refusal `login()` and the OAuth path end their first leg with, carrying the challenge in
 * `meta.challenge`. Sealed under the app's master key (`x secrets init`), so it needs no table and
 * no second secret — and a deployment that enrols a second factor without one fails here, loudly,
 * with `X_SEAL_KEY_MISSING`.
 */
export async function mfaChallengeRequired(
  auth: Auth,
  userId: string,
  keys: SealKeySource = {},
  { passwordHashes: proven }: MfaChallengeOptions = {},
): Promise<AuthError> {
  const held = proven ?? [(await auth.adapter.findUserById(userId))?.passwordHash ?? null];
  const challenge: MfaChallenge = {
    userId,
    nonce: randomHex(16),
    expiresAtMs: auth.clock.now().getTime() + MFA_CHALLENGE_TTL_MS,
    passwords: [...new Set(held.map(passwordDigest))],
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
  const { userId, nonce, expiresAtMs, passwords } = parsed;
  if (typeof userId !== 'string' || typeof nonce !== 'string' || typeof expiresAtMs !== 'number') {
    throw mfaChallengeInvalid();
  }
  // The server's clock decides. `>=` on a number that is not one is false, so a NaN is refused
  // by asking the question the way round that fails closed.
  if (!(auth.clock.now().getTime() < expiresAtMs)) throw mfaChallengeInvalid();
  if (passwords !== undefined && !isDigests(passwords)) throw mfaChallengeInvalid();
  return { userId, nonce, expiresAtMs, passwords };
}

export interface CompleteMfaOptions extends SealKeySource {
  /** The caller's address: a wrong code counts against it, exactly as a wrong password does. */
  readonly ip?: string | null | undefined;
  readonly userAgent?: string | null | undefined;
}

/** What an authenticator app shows, once the spaces a person types are gone. */
const TOTP_SHAPE = new RegExp(`^[0-9]{${TOTP_DIGITS}}$`);

/**
 * Finish a sign-in that stopped at `X_MFA_REQUIRED`: the challenge from `error.meta.challenge`
 * and either the six digits or one recovery code. Answers what `login()` answers.
 *
 * The guess is RESERVED before the code is looked at, against the account, the address and the
 * tenant — the buckets a password guess spends — so six digits are worth `maxAttempts` tries per
 * window and no more, and a wrong code is followed by `X_ACCOUNT_LOCKED`. A code is good once:
 * a TOTP step is claimed in `auth.totpReplay` and a recovery code is consumed by the adapter, each
 * in one atomic step, so two requests carrying one code cannot both finish, on any replica.
 */
export async function completeMfa(
  auth: Auth,
  challengeToken: string,
  code: string,
  options: CompleteMfaOptions = {},
): Promise<LoginResult> {
  const challenge = await openChallenge(auth, challengeToken, options);
  const user = await auth.adapter.findUserById(challenge.userId);
  if (user === null || user.disabledAt !== null || user.mfaSecret === null) {
    throw mfaChallengeInvalid();
  }
  const held = passwordDigest(user.passwordHash);
  if (challenge.passwords?.some((one) => timingSafeEqual(one, held)) === false) {
    throw mfaChallengeInvalid();
  }

  // Before anything is reserved: a stored value that is not sealed is the deployment's fault,
  // not a guess, and it is refused (`X_MFA_SECRET_UNSEALED`) rather than read.
  const secret = await openTotpSecret(user.mfaSecret, options);

  const ip = options.ip ?? null;
  const attempt = await openLoginAttempt(auth, accountKey(user.email), ip);
  await attempt.reserveOrg(user.orgId);

  const presented = typeof code === 'string' ? code.replaceAll(' ', '') : '';
  if (TOTP_SHAPE.test(presented)) {
    const now = auth.clock.now();
    const verdict = verifyTotp({ secret, code: presented, at: now });
    // Only a code that verified claims its step, so a wrong guess never writes.
    if (!verdict.ok || verdict.step === null) throw mfaCodeRejected();
    let claimed: boolean;
    try {
      claimed = await auth.totpReplay.claim(user.id, verdict.step, now);
    } catch (thrown) {
      // A store that is down reached no verdict, so the guess is not counted as a wrong one.
      await attempt.release();
      throw thrown;
    }
    // `=== true`: an answer that is anything else is not evidence the step was unspent.
    if (claimed !== true) throw mfaCodeRejected();
  } else {
    let consumed: boolean;
    try {
      consumed = await auth.adapter.consumeRecoveryCode(user.id, recoveryCodeHash(presented));
    } catch (thrown) {
      // A store that is down reached no verdict, so the guess is not counted as a wrong one.
      await attempt.release();
      throw thrown;
    }
    if (!consumed) throw mfaCodeRejected();
  }
  await attempt.succeed();

  const issued = await createSession(auth.sessions, {
    userId: user.id,
    ip,
    userAgent: options.userAgent,
    mfaSatisfied: true,
  });
  // After the session, for the reason `login` asks there: a reset may have landed since the read.
  await keepOnlyIf(auth, issued, async () => {
    const now = passwordHashOf(await auth.adapter.findUserById(user.id));
    const same = now !== undefined && timingSafeEqual(passwordDigest(now), held);
    if (!same) throw mfaChallengeInvalid();
  });
  return {
    actor: resolveActor({ kind: 'user', user, session: issued.session }),
    session: issued.session,
    token: issued.token,
    cookie: sessionCookie(issued.token, auth.sessions.policy),
  };
}
