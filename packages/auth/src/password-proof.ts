// Single responsibility: a password proven when a sign-in began, held true to its end. The KDF takes a
// tenth of a second and a reset may land inside it: the hash it writes must not go over the new one, and
// the session it writes must not outlive the password it was opened with.

import { isUltimateError, timingSafeEqual } from '@ultimat3/core';
import type { AuthUser } from './adapter';
import { checkAfterCommit } from './after-commit';
import type { Auth } from './auth';
import { openLoginAttempt } from './login-attempt';
import { hashPassword, verifyPassword } from './password';
import { accountKey, loginFailed } from './rate-limit';
import type { IssuedSession } from './session';
import { endSession } from './session-events';

/** The hash an enabled account holds, `undefined` for an account gone or disabled. */
export const passwordHashOf = (user: AuthUser | null): string | null | undefined =>
  user === null || user.disabledAt !== null ? undefined : user.passwordHash;

/** The account a password was proven for: its id, and the read that says what it is now. */
export interface ProvenAccount {
  readonly id: string;
  readonly now: () => Promise<AuthUser | null>;
}

/**
 * The hash `password` is proven against now, given the one it was proven against before. A changed
 * hash is not a refusal: another tab's sign-in may have stored a stronger one of the same password,
 * so the password itself is asked again, and only a wrong one is `loginFailed()`.
 */
export async function stillProven(
  auth: Auth,
  account: ProvenAccount,
  password: string,
  proven: string,
): Promise<string> {
  const hash = passwordHashOf(await account.now()) ?? null;
  if (hash !== null && timingSafeEqual(hash, proven)) return proven;
  const { ok } = await verifyPassword({ hash, password, params: auth.password.params });
  if (!ok || hash === null) throw loginFailed();
  return hash;
}

/**
 * One guess at the password of somebody signed in, asked again before something a lifted cookie must not do.
 * Metered as `login()` meters it, in the same buckets: a page that asks is no second place to guess at.
 */
export async function provePassword(
  auth: Auth,
  user: AuthUser,
  password: string,
  ip: string | null,
): Promise<boolean> {
  const attempt = await openLoginAttempt(auth, accountKey(user.email), ip);
  let ok: boolean;
  try {
    await attempt.reserveOrg(user.orgId);
    const hash = user.passwordHash;
    ({ ok } = await verifyPassword({ hash, password, params: auth.password.params }));
  } catch (thrown) {
    // No verdict: the gate is full, or a tenant's cap. Not a wrong guess.
    await attempt.release();
    throw thrown;
  }
  if (ok) await attempt.succeed();
  return ok;
}

/**
 * Today's cost for a password just proven against `proven`, while the plaintext is at hand: the only
 * moment it is possible without asking the person for anything. Answers the hash the row holds after,
 * which is the old one where somebody else's write is under way: the next sign-in stores it then.
 */
export async function strengthenHash(
  auth: Auth,
  account: ProvenAccount,
  password: string,
  proven: string,
): Promise<string> {
  const { adapter } = auth;
  const next = await hashPassword(password, auth.password.params);
  if (adapter.replacePasswordHash !== undefined) {
    if (await adapter.replacePasswordHash(account.id, proven, next)) return next;
    return await stillProven(auth, account, password, proven);
  }
  const held = await stillProven(auth, account, password, proven);
  if (held !== proven) return held;
  await adapter.updateUser(account.id, { passwordHash: next });
  return next;
}

/**
 * What ends a session after its commit: a refusal, a second factor the account got meanwhile, or the
 * password gate being full, which only a hash that changed gets as far as asking. Anything else is a
 * store that did not answer, and is asked again.
 */
const ENDS: ReadonlySet<string> = new Set(['X_UNAUTHENTICATED', 'X_MFA_REQUIRED', 'X_OVERLOADED']);

/**
 * `issued` stands only while `check` answers, asked now that the session is written, and once more after
 * the commit when a transaction holds it. What it throws now is rethrown, the session ended; what it
 * throws then has no caller left, and the session is ended all the same.
 */
export async function keepOnlyIf(
  auth: Auth,
  issued: IssuedSession,
  check: () => Promise<unknown>,
): Promise<void> {
  try {
    await check();
  } catch (thrown) {
    // What the check threw is what the caller has to hear. The token was handed to nobody, so a row this could
    // not delete (the store is down, the transaction is over) opens to nobody either.
    await endSession(auth.adapter, issued.session).catch(() => undefined);
    throw thrown;
  }
  checkAfterCommit(auth.adapter, issued.session, async () => {
    try {
      await check();
      return true;
    } catch (thrown) {
      if (isUltimateError(thrown) && ENDS.has(thrown.code)) return false;
      throw thrown;
    }
  });
}
