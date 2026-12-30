// Single responsibility: the world the second factor's races are tested in: one owner who signs in with a
// password, a mailed link, a provider or a passkey, and phones that show codes. Test-only, off `index.ts`.

import { type Actor, type FrozenClock, frozenClock } from '@ultimat3/core';
import type { AuthAdapter } from './adapter';
import { type Auth, defineAuth, type LoginResult, login, register } from './auth';
import { FAST_PARAMS, PASSWORD } from './auth-fixture';
import { signInWithIdentity } from './identity-provider';
import { redeem, signInLink } from './link-login-fixture';
import { type MemoryAuthAdapter, memoryAuthAdapter } from './memory-adapter';
import { enrolTotp, totpCode, totpStep } from './mfa';
import type { MfaRequiredFor } from './mfa-enrolment';
import { passkeyLogin } from './passkey-login';
import { softAuthenticator } from './soft-authenticator';
import { type ConfirmedTotpEnrolment, confirmTotpEnrolment } from './totp-enrolment';

export const EMAIL = 'ada@corp.test';
export const ORIGIN = 'https://app.example.com';
/** Where the owner sits, and where somebody who knows the password and nothing else does. */
export const HOME = '203.0.113.1';
export const AWAY = '203.0.113.66';

export interface Phone {
  readonly secret: string;
  /** The six digits it shows now, or `steps` windows from now. */
  code(steps?: number): string;
}

export interface FactorWorld {
  readonly auth: Auth;
  readonly adapter: MemoryAuthAdapter;
  readonly clock: FrozenClock;
  readonly id: string;
  enter(ip: string): Promise<LoginResult>;
  phone(): Phone;
  confirm(actor: Actor, phone: Phone, currentCode?: string): Promise<ConfirmedTotpEnrolment | null>;
}

export async function factorWorld(requiredFor?: MfaRequiredFor): Promise<FactorWorld> {
  const clock = frozenClock(1_700_000_000_000);
  const adapter = memoryAuthAdapter(clock);
  const auth: Auth = defineAuth({
    adapter,
    clock,
    password: { minLength: 12, params: FAST_PARAMS },
    providers: ['google'],
    passkeys: { rpId: 'example.com', origins: [ORIGIN] },
    ...(requiredFor === undefined ? {} : { mfa: { requiredFor } }),
  });
  const { id } = await register(auth, {
    email: EMAIL,
    password: PASSWORD,
    orgId: 'org-1',
    roles: ['owner'],
  });
  await adapter.updateUser(id, { emailVerifiedAt: clock.now() });
  return {
    auth,
    adapter,
    clock,
    id,
    enter: (ip) => login(auth, { email: EMAIL, password: PASSWORD, ip }),
    phone: () => {
      const { secret } = enrolTotp(auth, { account: EMAIL });
      return { secret, code: (steps = 0) => totpCode(secret, totpStep(clock.now()) + steps) };
    },
    confirm: (actor, { secret, code }, currentCode) =>
      confirmTotpEnrolment(auth, {
        actor,
        secret,
        code: code(),
        ...(currentCode === undefined ? {} : { currentCode }),
      }),
  };
}

/** Every way into the account that shows no code: ready to go, so the sign-in alone is under way. */
export async function doorsOf({ auth, adapter, clock, id }: FactorWorld) {
  const passkeys = passkeyLogin(auth);
  const device = await softAuthenticator({ origin: ORIGIN });
  const made = await device.create(await passkeys.registerOptions({ userId: id }));
  await passkeys.register({ userId: id, response: made });
  const response = await device.get(await passkeys.loginOptions());
  const { token } = await signInLink.issue(
    { store: adapter, clock, mail: { send: async () => {} } },
    { identifier: EMAIL, locale: 'en' },
  );
  const profile = {
    provider: 'google',
    providerAccountId: 'g-1',
    email: EMAIL,
    emailVerified: true,
    name: null,
  };
  return {
    password: () => login(auth, { email: EMAIL, password: PASSWORD, ip: AWAY }),
    link: () => redeem(auth, token, EMAIL),
    provider: () => signInWithIdentity(auth, { profile, expiresAt: null, claims: {} }),
    passkey: () => passkeys.login({ response }),
  } as const;
}

/** `during` runs once, whole, when the next session is about to be written: its account was read before. */
export function beforeNextSession(
  { adapter }: Pick<FactorWorld, 'adapter'>,
  during: () => Promise<unknown>,
): void {
  const create = adapter.createSession.bind(adapter);
  let waiting = true;
  adapter.createSession = async (session) => {
    if (waiting) {
      waiting = false;
      await during();
    }
    return await create(session);
  };
}

/** `during` runs once, whole, when the next second factor is about to be written: the account was read before. */
export function beforeFactorWrite(adapter: AuthAdapter, during: () => Promise<unknown>): void {
  let waiting = true;
  for (const name of ['replaceSecondFactor', 'replaceMfaSecret', 'updateUser']) {
    const write: unknown = Reflect.get(adapter, name, adapter);
    if (typeof write !== 'function') continue;
    Reflect.set(adapter, name, async (...args: readonly unknown[]): Promise<unknown> => {
      if (waiting) {
        waiting = false;
        await during();
      }
      return await write.apply(adapter, args);
    });
  }
}

/**
 * `auth` as a process leaves it that dies the moment `method` has answered: what that call wrote is written,
 * and nothing after it is ever sent. `died` resolves then; the call under test never settles.
 */
export function diesAfter(
  auth: Auth,
  method: keyof AuthAdapter,
): { readonly auth: Auth; readonly died: Promise<void> } {
  const { promise: died, resolve: die } = Promise.withResolvers<void>();
  let dead = false;
  const never = new Promise<never>(() => undefined);
  const adapter = new Proxy(auth.adapter, {
    get(target, member) {
      const value: unknown = Reflect.get(target, member, target);
      if (typeof value !== 'function') return value;
      return async (...args: readonly unknown[]): Promise<unknown> => {
        if (dead) return await never;
        const answer: unknown = await value.apply(target, args);
        if (member !== method) return answer;
        dead = true;
        die();
        return await never;
      };
    },
  });
  return { auth: { ...auth, adapter, sessions: { ...auth.sessions, store: adapter } }, died };
}
