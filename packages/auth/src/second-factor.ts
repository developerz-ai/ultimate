// Single responsibility: one guess at an account's second factor, for a sign-in that owes it and for the call
// that replaces it: metered with the password's guesses, checked, and spent.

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
}

/** As it is looked at: the spaces a person types are gone. */
export const presentedAs = (code: string): string =>
  typeof code === 'string' ? code.replaceAll(' ', '') : '';

/** The hash of a recovery code, `null` for what an authenticator shows. */
export const recoveryHashOf = (code: string): string | null => {
  const presented = presentedAs(code);
  return TOTP_SHAPE.test(presented) ? null : recoveryCodeHash(presented);
};

/** Whether the account still has the recovery code of this hash. */
export const holdsCode = (user: Pick<AuthUser, 'recoveryCodeHashes'>, hash: string): boolean =>
  user.recoveryCodeHashes.some((held) => timingSafeEqual(held, hash));

/** `rejected` is a wrong code or a spent one, and it stays counted; `spent` is `newStep`, already used. */
export type Guess = 'proven' | 'rejected' | 'spent';

/**
 * The guess is RESERVED before the code is looked at, against the account, the address and the tenant: the
 * buckets a password guess spends. A code is good once: a TOTP step is claimed in `auth.totpReplay` and a
 * recovery code consumed by the adapter, each in one atomic step, so two requests carrying one code cannot
 * both pass, on any replica.
 *
 * `change` is given where the guess is for a change of the factor itself: a recovery code is then left for the write
 * to take (`SessionSwap.spends`). Its `newStep` is a replacement's, the step of the code the new phone shows: spent
 * here as well. No option: `completeMfa` hands on what it was given.
 */
export async function proveSecondFactor(
  auth: Auth,
  user: AuthUser & { readonly mfaSecret: string },
  code: string,
  options: GuessOptions,
  change?: { readonly newStep?: number },
): Promise<Guess> {
  const newStep = change?.newStep;
  // Before anything is reserved: a stored value that is not sealed is the deployment's fault,
  // not a guess, and it is refused (`X_MFA_SECRET_UNSEALED`) rather than read.
  const secret = await openTotpSecret(user.mfaSecret, options);

  const attempt = await openLoginAttempt(auth, accountKey(user.email), options.ip ?? null);
  await attempt.reserveOrg(user.orgId);
  // A store that is down reached no verdict, so the guess is not counted as a wrong one.
  const asked = async <T>(question: () => Promise<T>): Promise<T> => {
    try {
      return await question();
    } catch (thrown) {
      await attempt.release();
      throw thrown;
    }
  };
  const now = auth.clock.now();
  // `=== true`: an answer that is anything else is not evidence the code was unspent.
  const claimed = async (step: number): Promise<boolean> =>
    (await asked(() => auth.totpReplay.claim(user.id, step, now))) === true;

  /** Two codes of two windows: a refusal of the new phone's may not cost the current one, which is still good. */
  const claimedBoth = async (shown: number, fresh: number): Promise<Guess> => {
    const guard = auth.totpReplay;
    const both = guard.claimBoth?.bind(guard);
    if (both === undefined) {
      if (!(await claimed(fresh))) return 'spent';
      return (await claimed(shown)) ? 'proven' : 'rejected';
    }
    const spent = await asked(() => both(user.id, [shown, fresh], now));
    if (!Array.isArray(spent)) return 'rejected';
    if (spent.includes(fresh)) return 'spent';
    return spent.length === 0 ? 'proven' : 'rejected';
  };

  const judged = async (): Promise<Guess> => {
    const hash = recoveryHashOf(code);
    if (hash === null) {
      const { ok, step } = verifyTotp({ secret, code: presentedAs(code), at: now });
      // Only a code that verified claims its step, so a wrong guess never writes.
      if (!ok || step === null) return 'rejected';
      // A step is spent once per person, whichever phone showed it: two codes of one window are one claim.
      if (newStep !== undefined && newStep !== step) return await claimedBoth(step, newStep);
      return (await claimed(step)) ? 'proven' : 'rejected';
    }
    // A guess that is none of the account's codes spends no step: `newStep` is claimed for whoever has one.
    if (!holdsCode(user, hash)) return 'rejected';
    if (newStep !== undefined) return (await claimed(newStep)) ? 'proven' : 'spent';
    // A change of the factor itself takes the recovery code with its write.
    if (change !== undefined) return 'proven';
    const taken = await asked(() => auth.adapter.consumeRecoveryCode(user.id, hash));
    return taken === true ? 'proven' : 'rejected';
  };

  const guess = await judged();
  if (guess === 'spent') await attempt.release();
  if (guess === 'proven') await attempt.succeed();
  return guess;
}

/** Whether two reads of an account found the same authenticator stored, `null` being none. */
export const sameFactor = (one: string | null, other: string | null): boolean =>
  one === null || other === null ? one === other : timingSafeEqual(one, other);

/** Whether two reads of an account found the same one, in everything an app's rule may look at. */
export const sameAccount = (one: AuthUser, other: AuthUser): boolean => Bun.deepEquals(one, other);

/** Whether the account has an authenticator, said to the type as well. */
export const hasAuthenticator = (
  user: AuthUser,
): user is AuthUser & { readonly mfaSecret: string } => user.mfaSecret !== null;
