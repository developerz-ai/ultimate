// Single responsibility: the second-factor secret at rest. A TOTP seed is symmetric — verifying a
// code needs the seed itself — so it is sealed under the app's master key, never hashed and never
// stored in the clear. One writer, one reader, and the one-shot that seals what predates them.

import { isSealed, openText, type SealKeySource, seal } from '@ultimat3/core';
import type { AuthAdapter, UserPatch, UserStore } from './adapter';
import { insistedOn, watched } from './after-commit';
import type { Auth } from './auth';
import { authWriteFailed, mfaSecretInvalid, mfaSecretUnsealed } from './errors';
import { base32Decode } from './mfa';
import { owesFactor } from './mfa-enrolment';
import { assertOneStep, currentCodeOwed } from './totp-enrolment-refusals';

/** The slice of the seam this file reads and writes — what a CLI holding only a database can supply. */
export interface MfaSecretStore {
  readonly adapter: Pick<UserStore, 'listUsersWithMfaSecret' | 'replaceMfaSecret' | 'updateUser'>;
}

/** Bound into the tag: a value sealed for any other column does not open as a TOTP secret. */
export const MFA_SECRET_PURPOSE = 'auth:x_users.mfa_secret';

/**
 * A secret as the column holds it. One nothing can derive a code from is refused before it is sealed:
 * sealed, it would be an opaque value nobody could tell was a lockout.
 */
export async function sealedTotpSecret(
  secret: string,
  keys: SealKeySource,
  asker: string,
): Promise<string> {
  if (typeof secret !== 'string' || base32Decode(secret).length === 0) {
    throw mfaSecretInvalid(asker);
  }
  return await seal(secret, { ...keys, purpose: MFA_SECRET_PURPOSE });
}

/**
 * The bare write: the base32 secret, sealed, onto the user's row, for an import or a script. A page a
 * person enrols on calls `confirmTotpEnrolment`, which asks for a code and keeps their session. A value
 * written past the two is refused by every reader until `sealMfaSecrets` has sealed it.
 *
 * Which session is enrolling is not said here. So for somebody `mfa.requiredFor` names, who had no
 * authenticator, EVERY session ends and any recovery code made before is dropped: a session held back
 * would otherwise be opened by an enrolment it had no part in. In one step, and only while there still is none:
 * where they enrolled themselves meanwhile it is `X_MFA_REQUIRED`, and theirs stands. Anybody else's sessions
 * stand, and their authenticator is written over, as they always were.
 */
export async function saveTotpSecret(
  auth: Auth | MfaSecretStore,
  userId: string,
  secret: string,
  keys: SealKeySource = {},
): Promise<void> {
  const mfaSecret = await sealedTotpSecret(secret, keys, 'saveTotpSecret');
  if ('sessions' in auth) {
    const user = await auth.adapter.findUserById(userId);
    if (user !== null && (await owesFactor(auth.mfa, user))) {
      const adapter: AuthAdapter = auth.adapter;
      assertOneStep(adapter);
      const first = { mfaSecret, recoveryCodeHashes: [] };
      const { answer, held } = await watched(() =>
        adapter.replaceSecondFactor(userId, null, first),
      );
      if (answer === null) {
        if ((await adapter.findUserById(userId)) !== null) throw currentCodeOwed('overtaken');
        throw authWriteFailed('replaceSecondFactor', 'x_users');
      }
      return await insistedOn({ kind: 'ended-for-user', userId, keepSessionId: null }, held);
    }
  }
  await store(auth, userId, { mfaSecret });
}

const store = async (auth: MfaSecretStore, userId: string, patch: UserPatch): Promise<void> => {
  const user = await auth.adapter.updateUser(userId, patch);
  if (user === null) throw authWriteFailed('updateUser', 'x_users');
};

/**
 * The base32 secret behind a stored value. A value that is not sealed is REFUSED, never read as
 * the secret it probably is: a plaintext read kept "for now" is a plaintext column forever.
 */
export async function openTotpSecret(stored: string, keys: SealKeySource = {}): Promise<string> {
  if (!isSealed(stored)) throw mfaSecretUnsealed();
  return await openText(stored, { ...keys, purpose: MFA_SECRET_PURPOSE });
}

export interface SealMfaSecretsReport {
  /** Values that were plaintext and are now sealed. */
  readonly sealed: number;
  /** Values that were already sealed, and were left exactly as they were. */
  readonly alreadySealed: number;
  /**
   * Rows whose secret changed between the read and the write — the user re-enrolled, or
   * un-enrolled, mid-run — and were left alone. A new enrolment is already sealed.
   */
  readonly skipped: number;
}

/** How many stored secrets are still plaintext — what `x doctor` reports before a user finds out. */
export async function countUnsealedMfaSecrets(auth: MfaSecretStore): Promise<number> {
  const stored = await auth.adapter.listUsersWithMfaSecret();
  return stored.filter((row) => !isSealed(row.mfaSecret)).length;
}

/**
 * The one-shot behind `x auth seal-mfa`: every plaintext `mfa_secret` sealed in place. Idempotent
 * — a sealed value is counted and never touched — so a run that stopped half way is finished by
 * running it again. The master key is resolved by the first `seal`, before any row is written.
 *
 * Each write is a compare-and-set on the value that was read: a row that changed underneath is
 * `skipped`, never overwritten with the secret it used to hold.
 */
export async function sealMfaSecrets(
  auth: MfaSecretStore,
  keys: SealKeySource = {},
): Promise<SealMfaSecretsReport> {
  let sealed = 0;
  let alreadySealed = 0;
  let skipped = 0;
  for (const row of await auth.adapter.listUsersWithMfaSecret()) {
    if (isSealed(row.mfaSecret)) {
      alreadySealed += 1;
      continue;
    }
    const value = await seal(row.mfaSecret, { ...keys, purpose: MFA_SECRET_PURPOSE });
    if (await auth.adapter.replaceMfaSecret(row.userId, row.mfaSecret, value)) sealed += 1;
    else skipped += 1;
  }
  return { sealed, alreadySealed, skipped };
}
