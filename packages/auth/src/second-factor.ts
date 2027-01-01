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
 * `newStep` is a replacement's alone, the step of the code its new phone shows: spent here as well, and a recovery
 * code is left for the write to take (`SessionSwap.spends`). No option: `completeMfa` hands on what it was given.
 */
export async function proveSecondFactor(
  auth: Auth,
  user: AuthUser & { readonly mfaSecret: string },
  code: string,
  options: GuessOptions,
  newStep?: number,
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

  const usedAlready = (step: number): Promise<boolean> =>
    spend(async () => (await auth.totpReplay.isUsed?.(user.id, step)) === true);

  const now = auth.clock.now();
  const newSpent = async (): Promise<boolean> => {
    if (newStep === undefined) return false;
    return !(await spend(() => auth.totpReplay.claim(user.id, newStep, now)));
  };

  const hash = recoveryHashOf(code);
  let spent: boolean;
  if (hash === null) {
    const verdict = verifyTotp({ secret, code: presentedAs(code), at: now });
    // Only a code that verified claims its step, so a wrong guess never writes.
    if (!verdict.ok || verdict.step === null) return 'rejected';
    const { step: shown } = verdict;
    // Two codes of two windows, and the new phone's is spent: said before the current one is spent for nothing.
    if (newStep !== undefined && newStep !== shown && (await usedAlready(newStep))) {
      await attempt.release();
      return 'spent';
    }
    if (!(await spend(() => auth.totpReplay.claim(user.id, shown, now)))) return 'rejected';
    // A step is spent once per person, whichever phone showed it: two codes of one window are one claim.
    spent = shown !== newStep && (await newSpent());
  } else {
    // A guess that is none of the account's codes spends no step: `newStep` is claimed for whoever has one.
    if (!holdsCode(user, hash)) return 'rejected';
    spent = await newSpent();
    const taken =
      newStep !== undefined || (await spend(() => auth.adapter.consumeRecoveryCode(user.id, hash)));
    if (!taken) return 'rejected';
  }
  if (spent) {
    await attempt.release();
    return 'spent';
  }
  await attempt.succeed();
  return 'proven';
}

/** Whether two reads of an account found the same authenticator stored, `null` being none. */
export const sameFactor = (one: string | null, other: string | null): boolean =>
  one === null || other === null ? one === other : timingSafeEqual(one, other);

/** Whether the account has an authenticator, said to the type as well. */
export const hasAuthenticator = (
  user: AuthUser,
): user is AuthUser & { readonly mfaSecret: string } => user.mfaSecret !== null;
