// Single responsibility: what every credential-flow suite needs — cheap KDF parameters, the password
// they all sign in with, the `AuthError` catcher, and an adapter with a member replaced or absent. Test
// files share them, and private copies are chances for one to drift from what the flow actually
// enforces. Not part of the public API — `index.ts` deliberately does not re-export it.

import type { AuthAdapter } from './adapter';
import { AuthError } from './errors';
import type { PasswordParams } from './password';

// Fast KDF parameters: these tests are about the credential flow, not argon2's cost.
export const FAST_PARAMS: PasswordParams = { algorithm: 'argon2id', memoryCost: 8192, timeCost: 1 };

export const PASSWORD = 'correct-horse-battery-staple-42';

/** Captures the thrown `AuthError`, or `undefined` when the call unexpectedly resolved. The
 *  caller's `expect(error?.code).toBe(...)` is then the assertion that fails, naming the code it
 *  wanted — a sentinel thrown from in here would carry no code and no fix. Anything that is not
 *  an `AuthError` is rethrown untouched: this helper never swallows an unexpected failure. */
export const caught = async (fn: () => Promise<unknown>): Promise<AuthError | undefined> => {
  try {
    await fn();
    return undefined;
  } catch (error) {
    if (error instanceof AuthError) return error;
    throw error;
  }
};

/**
 * `adapter` with some members replaced, the rest its own. A member named `undefined` is absent: an
 * adapter written before it joined the seam.
 */
export const adapterWith = (
  adapter: AuthAdapter,
  members: Partial<Record<keyof AuthAdapter, unknown>>,
): AuthAdapter =>
  new Proxy(adapter, {
    get(target, key) {
      if (Object.hasOwn(members, key)) return Reflect.get(members, key);
      const member: unknown = Reflect.get(target, key, target);
      return typeof member === 'function' ? member.bind(target) : member;
    },
  });

/** `run` as a running app is: under `test` the clock a suite froze times what a database's would. */
export async function asInProduction<T>(run: () => T | Promise<T>): Promise<T> {
  const declared = Bun.env['ULTIMATE_ENV'];
  try {
    Bun.env['ULTIMATE_ENV'] = 'production';
    return await run();
  } finally {
    if (declared === undefined) delete Bun.env['ULTIMATE_ENV'];
    else Bun.env['ULTIMATE_ENV'] = declared;
  }
}
