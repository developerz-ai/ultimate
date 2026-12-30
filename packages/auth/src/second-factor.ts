// Single responsibility: an account's second factor as a claim. One guess at it, for a sign-in that owes it
// and for the call that replaces it: metered with the password's guesses, checked, and spent. And the write
// of a new one, over the one that was read and no other.

import { type SealKeySource, timingSafeEqual } from '@ultimat3/core';
import type { AuthUser } from './adapter';
import type { Auth } from './auth';
import { openLoginAttempt } from './login-attempt';
import { recoveryCodeHash, TOTP_DIGITS, verifyTotp } from './mfa';
import { openTotpSecret } from './mfa-secret';
import { accountKey } from './rate-limit';

/** What an authenticator app shows, once the spaces a person types are gone. */
const TOTP_SHAPE = new RegExp(`^[0-9]{${TOTP_DIGITS}}$`);

export interface GuessOptions extends SealKeySource {
  readonly ip?: string | null | undefined;
  /** The step of a code shown WITH this one, a new phone's: spent by this call as well. */
  readonly newStep?: number | undefined;
}

/** `rejected` is a wrong code or a spent one, and it stays counted; `spent` is `newStep`, already used. */
export type Guess = 'proven' | 'rejected' | 'spent';

/**
 * The guess is RESERVED before the code is looked at, against the account, the address and the tenant: the
 * buckets a password guess spends. A code is good once: a TOTP step is claimed in `auth.totpReplay` and a
 * recovery code consumed by the adapter, each in one atomic step, so two requests carrying one code cannot
 * both pass, on any replica.
 */
export async function proveSecondFactor(
  auth: Auth,
  user: AuthUser & { readonly mfaSecret: string },
  code: string,
  options: GuessOptions,
): Promise<Guess> {
  // Before anything is reserved: a stored value that is not sealed is the deployment's fault,
  // not a guess, and it is refused (`X_MFA_SECRET_UNSEALED`) rather than read.
  const secret = await openTotpSecret(user.mfaSecret, options);

  const attempt = await openLoginAttempt(auth, accountKey(user.email), options.ip ?? null);
  await attempt.reserveOrg(user.orgId);
  // A store that is down reached no verdict, so the guess is not counted as a wrong one.
  const spend = async (claim: () => Promise<boolean>): Promise<boolean> => {
    try {
      // `=== true`: an answer that is anything else is not evidence the code was unspent.
      return (await claim()) === true;
    } catch (thrown) {
      await attempt.release();
      throw thrown;
    }
  };

  const now = auth.clock.now();
  const { newStep } = options;
  const newSpent = async (): Promise<boolean> => {
    if (newStep === undefined) return false;
    return !(await spend(() => auth.totpReplay.claim(user.id, newStep, now)));
  };

  const presented = typeof code === 'string' ? code.replaceAll(' ', '') : '';
  let spent: boolean;
  if (TOTP_SHAPE.test(presented)) {
    const verdict = verifyTotp({ secret, code: presented, at: now });
    // Only a code that verified claims its step, so a wrong guess never writes.
    if (!verdict.ok || verdict.step === null) return 'rejected';
    const { step: shown } = verdict;
    if (!(await spend(() => auth.totpReplay.claim(user.id, shown, now)))) return 'rejected';
    // A step is spent once per person, whichever phone showed it: two codes of one window are one claim.
    spent = shown !== newStep && (await newSpent());
  } else {
    const hash = recoveryCodeHash(presented);
    // A guess that is none of the account's codes spends no step: `newStep` is claimed for whoever has one.
    if (!user.recoveryCodeHashes.some((held) => timingSafeEqual(held, hash))) return 'rejected';
    // Before the recovery code, which a person has ten of: a new code already used must not cost one.
    spent = await newSpent();
    if (!spent && !(await spend(() => auth.adapter.consumeRecoveryCode(user.id, hash)))) {
      return 'rejected';
    }
  }
  if (spent) {
    await attempt.release();
    return 'spent';
  }
  await attempt.succeed();
  return 'proven';
}

type SecondFactor = Pick<AuthUser, 'mfaSecret' | 'recoveryCodeHashes'>;

/** Whether two reads of an account found the same authenticator stored, `null` being none. */
export const sameFactor = (one: string | null, other: string | null): boolean =>
  one === null || other === null ? one === other : timingSafeEqual(one, other);

/**
 * The account's second factor written only while it is still `expected`, `null` for none: the row as it is
 * after, or `null` where somebody else's enrolment came first. An adapter with no such write is asked by what
 * each has: its compare-and-set on the secret, and for a first one the row once more before it is written.
 */
export async function writeSecondFactor(
  { adapter }: Pick<Auth, 'adapter'>,
  userId: string,
  expected: string | null,
  next: SecondFactor,
): Promise<AuthUser | null> {
  if (adapter.replaceSecondFactor !== undefined) {
    return await adapter.replaceSecondFactor(userId, expected, next);
  }
  if (expected !== null && next.mfaSecret !== null) {
    if (!(await adapter.replaceMfaSecret(userId, expected, next.mfaSecret))) return null;
    return await adapter.updateUser(userId, { recoveryCodeHashes: next.recoveryCodeHashes });
  }
  const now = await adapter.findUserById(userId);
  if (now === null || !sameFactor(now.mfaSecret, expected)) return null;
  return await adapter.updateUser(userId, next);
}

/** Whether the account has an authenticator, said to the type as well. */
export const hasAuthenticator = (
  user: AuthUser,
): user is AuthUser & { readonly mfaSecret: string } => user.mfaSecret !== null;
