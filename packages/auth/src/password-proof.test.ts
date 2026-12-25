// A sign-in whose password changes under it, over both adapter shapes: one with the two members that
// make it one step, one written before them. The races on a real server and two connections are
// `password-reset-race.live.test.ts`.

import { describe, expect, test } from 'bun:test';
import type { AuthAdapter } from './adapter';
import { type Auth, defineAuth, login } from './auth';
import { adapterWith, caught, FAST_PARAMS, PASSWORD } from './auth-fixture';
import { memoryAuthAdapter } from './memory-adapter';
import { totpCode, totpStep } from './mfa';
import { completeMfa, mfaChallengeRequired } from './mfa-challenge';
import { mfaChallengeOf } from './mfa-handoff';
import { saveTotpSecret } from './mfa-secret';
import { hashPassword, needsRehash } from './password';
import { updatePrivileges } from './privileges';

const EMAIL = 'ada@corp.test';
const NEW = 'the-new-password-43';
const SECRET = 'JBSWY3DPEHPK3PXP';
const WEAK = { algorithm: 'argon2id', memoryCost: 4096, timeCost: 1 } as const;

const SHAPES: readonly (readonly [string, (adapter: AuthAdapter) => AuthAdapter])[] = [
  ['an adapter with the members', (adapter) => adapter],
  [
    'an adapter written before them',
    (adapter) => adapterWith(adapter, { replacePasswordHash: undefined }),
  ],
];

/**
 * `before` runs once, as the first of `methods` is called and before it answers. `findUserByEmail`: as
 * it is called again, for the first call is what finds the account.
 */
const interrupted = (
  adapter: AuthAdapter,
  methods: readonly ('createSession' | 'replacePasswordHash' | 'findUserByEmail')[],
  before: () => Promise<unknown>,
): AuthAdapter => {
  let left = 1;
  let found = false;
  const members = methods.map((method) => {
    const call = Reflect.get(adapter, method, adapter) as (...args: unknown[]) => unknown;
    return [
      method,
      async (...args: unknown[]) => {
        const finding = method === 'findUserByEmail' && !found;
        if (finding) found = true;
        else if (left-- > 0) await before();
        return await call.apply(adapter, args);
      },
    ];
  });
  return adapterWith(adapter, Object.fromEntries(members));
};

describe.each(SHAPES)('a password changed during a sign-in, on %s', (_name, shape) => {
  const setup = async (params: typeof WEAK | typeof FAST_PARAMS = FAST_PARAMS) => {
    const stored = memoryAuthAdapter();
    const over = (adapter: AuthAdapter): Auth =>
      defineAuth({ adapter: shape(adapter), password: { params: FAST_PARAMS } });
    const passwordHash = await hashPassword(PASSWORD, params);
    await stored.createUser({
      id: 'ada',
      email: EMAIL,
      passwordHash,
      orgId: null,
      roles: [],
      createdAt: new Date(),
    });
    const newHash = await hashPassword(NEW, FAST_PARAMS);
    const reset = () => updatePrivileges(over(stored), 'ada', { passwordHash: newHash });
    return { stored, over, reset, newHash };
  };
  const signIn = (auth: Auth, password: string) => login(auth, { email: EMAIL, password });

  test('a session written after the reset is refused and gone', async () => {
    const { stored, over, reset } = await setup();
    const auth = over(interrupted(stored, ['createSession'], reset));
    expect((await caught(() => signIn(auth, PASSWORD)))?.code).toBe('X_UNAUTHENTICATED');
    expect(await stored.listSessions('ada')).toEqual([]);
    expect((await signIn(over(stored), NEW)).actor.id).toBe('ada');
  });

  test('the stronger hash is not written over a reset, and is where nothing changed', async () => {
    const raced = await setup(WEAK);
    // The first read past the KDF: the compare-and-set itself, or the read it falls back to.
    const past = ['replacePasswordHash', 'findUserByEmail'] as const;
    const auth = raced.over(interrupted(raced.stored, past, raced.reset));
    expect((await caught(() => signIn(auth, PASSWORD)))?.code).toBe('X_UNAUTHENTICATED');
    expect((await raced.stored.findUserById('ada'))?.passwordHash).toBe(raced.newHash);

    const alone = await setup(WEAK);
    await signIn(alone.over(alone.stored), PASSWORD);
    const kept = (await alone.stored.findUserById('ada'))?.passwordHash ?? '';
    expect(needsRehash(kept, FAST_PARAMS)).toBe(false);
  });

  test('a changed hash of the same password refuses nobody', async () => {
    const { stored, over } = await setup();
    const again = await hashPassword(PASSWORD, FAST_PARAMS);
    const auth = over(
      interrupted(stored, ['createSession'], () =>
        stored.updateUser('ada', { passwordHash: again }),
      ),
    );
    expect((await signIn(auth, PASSWORD)).actor.id).toBe('ada');
    expect(await stored.listSessions('ada')).toHaveLength(1);
  });

  test('an account whose password was removed, or that was disabled, keeps no session', async () => {
    for (const patch of [
      { passwordHash: null },
      { disabledAt: new Date() },
      { passwordHash: await hashPassword(PASSWORD, FAST_PARAMS), disabledAt: new Date() },
    ]) {
      const { stored, over } = await setup();
      const auth = over(
        interrupted(stored, ['createSession'], () => stored.updateUser('ada', patch)),
      );
      expect((await caught(() => signIn(auth, PASSWORD)))?.code).toBe('X_UNAUTHENTICATED');
      expect(await stored.listSessions('ada')).toEqual([]);
    }
  });

  test('a challenge ends with the password, whichever door opened it, and a second leg too', async () => {
    const { stored, over, reset } = await setup();
    const auth = over(stored);
    await saveTotpSecret(auth, 'ada', SECRET);
    const code = () => totpCode(SECRET, totpStep(new Date()));
    const finish = (on: Auth, sealed: string) =>
      caught(() => completeMfa(on, sealed, code())).then((error) => error?.code);
    const byPassword = mfaChallengeOf(await caught(() => signIn(auth, PASSWORD))) ?? '';
    // A first leg that proved no password: a provider's, a link's, an app's own.
    const byLink = mfaChallengeOf(await mfaChallengeRequired(auth, 'ada')) ?? '';

    const midway = over(interrupted(stored, ['createSession'], reset));
    expect(await finish(midway, byPassword)).toBe('X_UNAUTHENTICATED');
    expect(await stored.listSessions('ada')).toEqual([]);
    for (const sealed of [byPassword, byLink]) {
      expect(await finish(auth, sealed)).toBe('X_UNAUTHENTICATED');
    }
    const after = mfaChallengeOf(await mfaChallengeRequired(auth, 'ada')) ?? '';
    // The step above is spent; the one after it is within the drift a phone's clock is given.
    const next = totpCode(SECRET, totpStep(new Date()) + 1);
    expect((await completeMfa(auth, after, next)).actor.id).toBe('ada');
  });
});

test('what the check threw is what the caller hears when ending the session fails too', async () => {
  const stored = memoryAuthAdapter();
  await stored.createUser({
    id: 'ada',
    email: EMAIL,
    passwordHash: await hashPassword(PASSWORD, FAST_PARAMS),
    orgId: null,
    roles: [],
    createdAt: new Date(),
  });
  const down = new TypeError('the store went away');
  let reads = 0;
  const failing = adapterWith(stored, {
    findUserByEmail: (email: string) => {
      reads += 1;
      return reads === 1 ? stored.findUserByEmail(email) : Promise.reject(down);
    },
    deleteSession: () => Promise.reject(new TypeError('still away')),
  });
  const auth = defineAuth({ adapter: failing, password: { params: FAST_PARAMS } });
  await expect(login(auth, { email: EMAIL, password: PASSWORD })).rejects.toBe(down);
});

// An app's test replaces the one read it means, and signs its person in over that adapter: a sign-in
// asked for no account by id on 33.2.0.
test('a sign-in by address asks for its account by address, before and after', async () => {
  const stored = memoryAuthAdapter();
  const passwordHash = await hashPassword(PASSWORD, FAST_PARAMS);
  const ada = { id: 'ada', email: EMAIL, passwordHash, orgId: null, roles: [] };
  await stored.createUser({ ...ada, createdAt: new Date() });
  const byId = { asked: 0 };
  const over = (adapter: AuthAdapter): Auth =>
    defineAuth({ adapter, password: { params: FAST_PARAMS } });
  const noId = adapterWith(stored, {
    findUserById: async () => {
      byId.asked += 1;
      return null;
    },
  });
  expect((await login(over(noId), { email: EMAIL, password: PASSWORD })).actor.id).toBe('ada');
  expect(byId.asked).toBe(0);
  // The app changed its address while it signed in: still that account, and nobody is refused for it.
  let found = 0;
  const moved = adapterWith(stored, {
    findUserByEmail: async (email: string) => {
      found += 1;
      return found === 1 ? await stored.findUserByEmail(email) : null;
    },
  });
  expect((await login(over(moved), { email: EMAIL, password: PASSWORD })).actor.id).toBe('ada');
});
