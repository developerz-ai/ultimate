// Single responsibility: the one boot line for an `AuthAdapter` that compiles without a member a race
// needs. Such a member is optional until the next major, and nobody reads the docs of an adapter that
// still compiles, so the process says which one is missing and what stays open without it.

import { bootWarning, NotImplementedError } from '@ultimat3/core';
import type { AuthAdapter } from './adapter';

type Closing = 'replacePasswordHash' | 'replaceSecondFactor' | 'removeFromOrg';

/** What a reader can still see happen, never the mechanism. */
const LEAVES_OPEN: Readonly<Record<Closing, string>> = {
  replacePasswordHash: 'a sign-in running during a password reset can store the old password again',
  replaceSecondFactor:
    'confirmTotpEnrolment is refused, so is removeTotpEnrolment, and saveTotpSecret for whoever mfa.requiredFor holds back: nobody can add an authenticator through them, or take one off',
  removeFromOrg:
    'a removal that stops half way leaves the person out of the org with their api keys for it live',
};
const CLOSING = Object.keys(LEAVES_OPEN) as readonly Closing[];

/**
 * Said once per process, by the role people sign in on. Never rejects: an adapter that cannot be looked
 * at yet (a lazy one, a stub), or a `ROLE` that is none, is not this line's to refuse.
 */
export async function warnAdapterGaps(adapter: AuthAdapter): Promise<void> {
  try {
    const missing = CLOSING.filter((member) => typeof adapter[member] !== 'function');
    if (missing.length === 0) return;
    await bootWarning({
      // Core's code for a driver without a feature: the member is absent, and nothing throws for it.
      code: NotImplementedError.code,
      roles: ['web'],
      once: 'process',
      message: `the auth adapter has no ${missing.join(', no ')}: ${missing.map((member) => LEAVES_OPEN[member]).join('; ')}`,
      fields: {
        adapter: adapter.name,
        missing,
        fix: `defineAuth({ adapter })   # give this adapter ${missing.join(', ')}, and let updateUser honour its third argument: packages/auth/README.md, "Adapter seam", says what each must do in one step`,
      },
    });
  } catch {
    // Whatever it was, the first sign-in meets it with a caller to tell.
  }
}
