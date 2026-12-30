// `defineAuth({ mfa: { requiredFor } })`: somebody the app says must have an authenticator, and who
// has none, is signed in as an actor that may enrol and nothing else — at every door, on every
// request, until they do. The failure case first: a full actor for one of them is the whole defect.

import { describe, expect, test } from 'bun:test';
import { frozenClock, userActor, withFacts } from '@ultimat3/core';
import type { AuthUser } from './adapter';
import { apiKeyActor, issueApiKey, verifyApiKey } from './api-keys';
import { type Auth, authenticate, defineAuth, login, register } from './auth';
import { caught, FAST_PARAMS, PASSWORD } from './auth-fixture';
import { signInWithIdentity } from './identity-provider';
import { redeem, signInLink } from './link-login-fixture';
import { memoryAuthAdapter } from './memory-adapter';
import { recoveryCodeHash } from './mfa';
import { type MfaRequiredFor, owesMfaEnrolment } from './mfa-enrolment';
import { saveTotpSecret } from './mfa-secret';
import { passkeyLogin } from './passkey-login';
import { softAuthenticator } from './soft-authenticator';

const EMAIL = 'ada@corp.test';
const SECRET = 'JBSWY3DPEHPK3PXP';
const ORIGIN = 'https://app.example.com';
const GOOGLE = {
  provider: 'google',
  providerAccountId: 'g-1',
  email: EMAIL,
  emailVerified: true,
  name: null,
};

async function world(requiredFor?: MfaRequiredFor) {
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
  await adapter.updateUser(id, {
    emailVerifiedAt: clock.now(),
    permissions: ['post:publish'],
    scopes: ['tenancy:cross'],
  });
  return { auth, adapter, clock, id };
}

/** What the actor may do, and whether it is sent to enrol. */
const reach = (actor: Parameters<typeof owesMfaEnrolment>[0]) => ({
  owes: owesMfaEnrolment(actor),
  grants: [actor?.roles, actor?.permissions, actor?.scopes],
});
const HELD = { owes: true, grants: [[], [], []] };
const FULL = { owes: false, grants: [['owner'], ['post:publish'], ['tenancy:cross']] };

describe('mfa.requiredFor', () => {
  test('who must have an authenticator and has none may enrol and nothing else', async () => {
    const { auth, id } = await world(() => true);
    const { actor, token, session } = await login(auth, { email: EMAIL, password: PASSWORD });
    expect(reach(actor)).toEqual(HELD);
    const next = await authenticate(auth, token);
    expect(reach(next)).toEqual(HELD);
    // Who they are is known: the enrolment page has to write to somebody's row.
    expect([next.id, next.orgId, next.sessionId]).toEqual([id, 'org-1', session.id]);
  });

  test('every other door answers the same actor', async () => {
    let required = false;
    const { auth, adapter, clock, id } = await world(() => required);
    const passkeys = passkeyLogin(auth);
    const device = await softAuthenticator({ origin: ORIGIN });
    const created = await device.create(await passkeys.registerOptions({ userId: id }));
    await passkeys.register({ userId: id, response: created });
    required = true;
    const { token } = await signInLink.issue(
      { store: adapter, clock, mail: { send: async () => {} } },
      { identifier: EMAIL, locale: 'en' },
    );
    const linked = await redeem(auth, token, EMAIL);
    expect([reach(linked.actor), linked.session.mfaSatisfied]).toEqual([HELD, false]);

    const federated = await signInWithIdentity(auth, {
      profile: GOOGLE,
      expiresAt: null,
      claims: {},
    });
    expect(reach(federated.actor)).toEqual(HELD);

    const response = await device.get(await passkeys.loginOptions());
    // Held back like the others, though a passkey is two factors and its session says so.
    const keyed = await passkeys.login({ response });
    expect([reach(keyed.actor), keyed.session.mfaSatisfied]).toEqual([HELD, true]);
  });

  test('an enrolment opens no session that never showed the code: not one held back', async () => {
    const { auth, adapter, id } = await world(() => true);
    // Somebody who knows the password and nothing else, waiting for the owner to enrol.
    const waiting = await login(auth, { email: EMAIL, password: PASSWORD, ip: '203.0.113.66' });
    await login(auth, { email: EMAIL, password: PASSWORD, ip: '203.0.113.1' });
    await saveTotpSecret(auth, id, SECRET);
    // Which of them enrolled is not said to `saveTotpSecret`, so none is let in: each shows a code.
    expect((await caught(() => authenticate(auth, waiting.token)))?.code).toBe('X_UNAUTHENTICATED');
    expect(await adapter.listSessions(id)).toEqual([]);
  });

  test('nor one opened before the rule was switched on, idle ever since', async () => {
    let required = false;
    const { auth, id } = await world(() => required);
    const before = await login(auth, { email: EMAIL, password: PASSWORD });
    expect(reach(before.actor)).toEqual(FULL);
    required = true;
    await saveTotpSecret(auth, id, SECRET);
    expect((await caught(() => authenticate(auth, before.token)))?.code).toBe('X_UNAUTHENTICATED');
  });

  test('a sign-in under way while somebody enrols is asked for the code, at every door', async () => {
    const doors: Record<string, (auth: Auth, w: Awaited<ReturnType<typeof world>>) => unknown> = {
      password: (auth) => login(auth, { email: EMAIL, password: PASSWORD }),
      link: async (auth, { adapter, clock }) => {
        const runtime = { store: adapter, clock, mail: { send: async () => {} } };
        const { token } = await signInLink.issue(runtime, { identifier: EMAIL, locale: 'en' });
        return await redeem(auth, token, EMAIL);
      },
      provider: (auth) =>
        signInWithIdentity(auth, { profile: GOOGLE, expiresAt: null, claims: {} }),
    };
    for (const [door, enter] of Object.entries(doors)) {
      const w = await world(() => true);
      const { auth, adapter, id } = w;
      // The account was read, and the enrolment lands before the session of that sign-in is stored.
      const create = adapter.createSession.bind(adapter);
      adapter.createSession = async (session) => {
        await saveTotpSecret(auth, id, SECRET);
        return await create(session);
      };
      const refused = await caught(async () => enter(auth, w));
      expect({ door, code: refused?.code }).toEqual({ door, code: 'X_MFA_REQUIRED' });
      expect({ door, left: await adapter.listSessions(id) }).toEqual({ door, left: [] });
    }
  });

  test('a passkey is no way round it: none is added until the authenticator is', async () => {
    const { auth, adapter, id } = await world(() => true);
    const passkeys = passkeyLogin(auth);
    const refused = await caught(() => passkeys.registerOptions({ userId: id }));
    expect(refused?.code).toBe('X_FORBIDDEN');
    await adapter.updateUser(id, { recoveryCodeHashes: [recoveryCodeHash('AAAA-BBBB')] });
    await saveTotpSecret(auth, id, SECRET);
    // Nor are recovery codes somebody made before it: they are no part of this authenticator.
    expect((await adapter.findUserById(id))?.recoveryCodeHashes).toEqual([]);
    expect((await passkeys.registerOptions({ userId: id })).rp.id).toBe('example.com');
  });

  test('nobody the rule does not name sees a change: their sessions stand, as with no rule', async () => {
    for (const rule of [undefined, () => false]) {
      const { auth, id } = await world(rule);
      const { token } = await login(auth, { email: EMAIL, password: PASSWORD });
      await saveTotpSecret(auth, id, SECRET);
      expect(reach(await authenticate(auth, token))).toEqual(FULL);
    }
  });

  test('it is asked on every request, of the row as it is: a switch counts at once', async () => {
    let required = new Set<string | null>();
    const { auth } = await world(async (user: AuthUser) => required.has(user.orgId));
    const { actor, token } = await login(auth, { email: EMAIL, password: PASSWORD });
    expect(reach(actor)).toEqual(FULL);
    required = new Set(['org-1']);
    expect(reach(await authenticate(auth, token))).toEqual(HELD);
    required = new Set(['org-2']);
    expect(reach(await authenticate(auth, token))).toEqual(FULL);
  });

  test('only `false` lets anybody past, and a rule that throws fails the request', async () => {
    for (const answer of [undefined, null, 0, [], 'no']) {
      const { auth } = await world((() => answer) as unknown as MfaRequiredFor);
      const { actor } = await login(auth, { email: EMAIL, password: PASSWORD });
      expect(reach(actor)).toEqual(HELD);
    }
    const down = new TypeError('connection refused');
    let failing = false;
    const { auth } = await world(async () => {
      if (failing) throw down;
      return false;
    });
    const { token } = await login(auth, { email: EMAIL, password: PASSWORD });
    failing = true;
    expect(await authenticate(auth, token).catch((error: unknown) => error)).toBe(down);
  });

  test('left out, a sign-in with no authenticator is what it was', async () => {
    const { auth } = await world();
    const { actor, token } = await login(auth, { email: EMAIL, password: PASSWORD });
    expect(reach(actor)).toEqual(FULL);
    expect(reach(await authenticate(auth, token))).toEqual(FULL);
    expect(auth.mfa).toEqual({ issuer: 'Ultimate', required: false });
  });

  test('a rule that is no function is refused where it is declared', async () => {
    for (const requiredFor of [true, ['owner'], 'owner']) {
      const mfa = { requiredFor } as unknown as { requiredFor: MfaRequiredFor };
      const error = await caught(async () => defineAuth({ adapter: memoryAuthAdapter(), mfa }));
      expect(error?.code).toBe('X_CONFIG_INVALID');
      expect(error?.fix).toContain('requiredFor: (user) =>');
    }
  });

  test('an api key is its own credential and is not held back', async () => {
    const { auth, adapter, clock, id } = await world(() => true);
    const { plaintext, record } = issueApiKey({ env: 'dev', scopes: ['post:read'], clock });
    await adapter.putApiKey(record);
    const actor = apiKeyActor(await verifyApiKey(auth.adapter, plaintext, clock));
    expect(reach(actor)).toEqual({ owes: false, grants: [[], ['post:read'], ['post:read']] });
    expect(id).not.toBe(actor.id);
  });
});

describe('owesMfaEnrolment', () => {
  test('survives the facts an app adds to the actor, and is false of everybody else', async () => {
    const { auth } = await world(() => true);
    const { actor } = await login(auth, { email: EMAIL, password: PASSWORD });
    expect(owesMfaEnrolment(withFacts(actor, {}))).toBe(true);
    expect(owesMfaEnrolment(userActor({ id: 'ada' }))).toBe(false);
    expect(owesMfaEnrolment(await authenticate(auth, null))).toBe(false);
    for (const nobody of [null, undefined]) expect(owesMfaEnrolment(nobody)).toBe(false);
  });
});
