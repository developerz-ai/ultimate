// Single responsibility: which account a login names — an email, or a handle an app resolves
// through `defineAuth({ handles })` — as the bucket key its failures count against and the lookup
// that finds the user. Both spellings normalise before either is used, so a bucket keyed one way
// and a row found another cannot hand a sprayer a fresh budget per spelling.

import type { AuthUser } from './adapter';
import type { Auth, LoginInput } from './auth';
import { normaliseEmail } from './email';
import { handlesUndeclared } from './errors';
import { accountKey } from './rate-limit';

/** An app's lookup from a normalised handle to the auth user's id, or `null` for nobody. */
export type HandleDirectory = (handle: string) => Promise<string | null>;

/**
 * Trim, then lowercase: a handle differing only in case or surrounding space is one account. The
 * app's lookup receives this form, so its table must store handles the same way.
 */
export const normaliseHandle = (handle: string): string => handle.trim().toLowerCase();

export interface LoginIdentity {
  /** The ACCOUNT bucket — prefixed apart from an email's, so the two namespaces never meet. */
  readonly key: string;
  readonly find: () => Promise<AuthUser | null>;
  /**
   * The account `find` answered, read again as it is now. An email is looked up by that email once
   * more, so an adapter is asked no question this sign-in did not ask already, and by id only where
   * the address has changed since. A handle's account is read by id, as `find` read it.
   */
  readonly again: (userId: string) => Promise<AuthUser | null>;
}

export function loginIdentity(auth: Auth, input: LoginInput): LoginIdentity {
  const byId = (id: string) => auth.adapter.findUserById(id);
  if (input.handle === undefined) {
    const email = normaliseEmail(input.email);
    const find = () => auth.adapter.findUserByEmail(email);
    return {
      key: accountKey(email),
      find,
      async again(userId) {
        const now = await find();
        return now?.id === userId ? now : await byId(userId);
      },
    };
  }
  const handles = auth.handles;
  if (handles === undefined) throw handlesUndeclared();
  const handle = normaliseHandle(input.handle);
  return {
    key: `account-handle:${handle}`,
    async find() {
      const id = await handles(handle);
      return id === null ? null : await byId(id);
    },
    again: byId,
  };
}
