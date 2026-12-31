// `confirmTotpEnrolment`, and the attack it exists for played whole: somebody who knows the password
// signs in first, prepares whatever they can while they are held back, and waits for the owner to enrol.
// Nothing they hold may be worth anything afterwards.

import { describe, expect, test } from 'bun:test';
import { type Actor, ctxOf, frozenClock, runWithContext } from '@ultimat3/core';
import { apiKeyActor, issueApiKey, verifyApiKey } from './api-keys';
import { type Auth, authenticate, defineAuth, login, register } from './auth';
import { caught, FAST_PARAMS, PASSWORD } from './auth-fixture';
import { authorizeUrl, pkce, serverFixture } from './authorization-server-fixture';
import { memoryAuthAdapter } from './memory-adapter';
import { enrolTotp, recoveryCodeHash, totpCode, totpStep } from './mfa';
import { completeMfa } from './mfa-challenge';
import { type MfaRequiredFor, owesMfaEnrolment } from './mfa-enrolment';
import { openTotpSecret, saveTotpSecret } from './mfa-secret';
import { passkeyLogin } from './passkey-login';
import { beforeFactorWrite } from './second-factor-fixture';
import { softAuthenticator } from './soft-authenticator';
import { confirmTotpEnrolment } from './totp-enrolment';

const EMAIL = 'ada@corp.test';
const ORIGIN = 'https://app.example.com';

async function world(requiredFor?: MfaRequiredFor) {
  const clock = frozenClock(1_700_000_000_000);
  const adapter = memoryAuthAdapter(clock);
  const auth: Auth = defineAuth({
    adapter,
    clock,
    password: { minLength: 12, params: FAST_PARAMS },
    passkeys: { rpId: 'example.com', origins: [ORIGIN] },
    ...(requiredFor === undefined ? {} : { mfa: { requiredFor } }),
  });
  const { id } = await register(auth, {
    email: EMAIL,
    password: PASSWORD,
    orgId: 'org-1',
    roles: ['owner'],
  });
  const enter = (ip: string) => login(auth, { email: EMAIL, password: PASSWORD, ip });
  /** A phone of one's own: its secret, and the six digits it shows now. */
  const phone = () => {
    const { secret } = enrolTotp(auth, { account: EMAIL });
    return { secret, code: () => totpCode(secret, totpStep(clock.now())) };
  };
  const confirm = (actor: Actor, { secret, code }: ReturnType<typeof phone>) =>
    confirmTotpEnrolment(auth, { actor, secret, code: code() });
  return { auth, adapter, clock, id, enter, phone, confirm };
}

const unwrap = <T>(value: T | null): T => value ?? expect.unreachable('the code was the right one');

describe('the whole attack: the password alone, signed in first, waiting for the owner to enrol', () => {
  test('its session, a passkey, an api key and an OAuth grant are all worthless', async () => {
    const { auth, adapter, clock, id, enter, phone, confirm } = await world(() => true);
    const { server, client } = await serverFixture();
    const passkeys = passkeyLogin(auth);
    const device = await softAuthenticator({ origin: ORIGIN });

    const attacker = await enter('203.0.113.66');
    expect(attacker.actor.roles).toEqual([]);

    // Held back, in a request of theirs: every other way in this package can mint is refused.
    const request = await server.readRequest(authorizeUrl(client.clientId, pkce().challenge));
    if (!request.ok) return expect.unreachable('the fixture’s own request');
    const tries: Record<string, () => Promise<unknown>> = {
      'passkey options': () => passkeys.registerOptions({ userId: id }),
      'passkey itself': () => passkeys.register({ userId: id, response: {} }),
      'api key': async () => issueApiKey({ env: 'dev', scopes: ['post:read'], userId: id, clock }),
      'oauth grant': () => server.approve({ request: request.request, subject: id }),
      'device grant': () =>
        server.approveDevice({
          userCode: 'ABCD-EFGH',
          key: '203.0.113.66',
          subject: id,
          scopes: [],
        }),
    };
    for (const [name, attempt] of Object.entries(tries)) {
      const refused = await caught(() =>
        runWithContext(ctxOf({ actor: attacker.actor }), async () => attempt()),
      );
      expect({ name, code: refused?.code }).toEqual({ name, code: 'X_FORBIDDEN' });
    }
    expect(await adapter.listPasskeys(id)).toEqual([]);
    expect(await adapter.listApiKeys(id)).toEqual([]);
    // Recovery codes through a page of the app’s that asked nobody: they are not for this phone.
    await adapter.updateUser(id, { recoveryCodeHashes: [recoveryCodeHash('AAAA-BBBB')] });

    const owner = await enter('203.0.113.1');
    const done = unwrap(await confirm(owner.actor, phone()));
    expect(done.actor.roles).toEqual(['owner']);
    expect((await authenticate(auth, done.token)).roles).toEqual(['owner']);

    // The old token, under both ids it could be tried by, and a fresh sign-in with the same password.
    for (const { token } of [attacker, owner]) {
      expect((await caught(() => authenticate(auth, token)))?.code).toBe('X_UNAUTHENTICATED');
    }
    const again = await caught(() => enter('203.0.113.66'));
    expect(again?.code).toBe('X_MFA_REQUIRED');
    const challenge = String(again?.meta?.['challenge']);
    for (const guess of ['000000', 'AAAA-BBBB']) {
      expect((await caught(() => completeMfa(auth, challenge, guess)))?.code).toBe(
        'X_UNAUTHENTICATED',
      );
    }
    expect((await adapter.listSessions(id)).map((one) => one.id)).toEqual([done.session.id]);

    // The owner loses nothing: what they add now, they add with the code shown.
    await runWithContext(ctxOf({ actor: done.actor }), async () => {
      const options = await passkeys.registerOptions({ userId: id });
      await passkeys.register({ userId: id, response: await device.create(options) });
      const { plaintext, record } = issueApiKey({ env: 'dev', scopes: ['post:read'], clock });
      await adapter.putApiKey(record);
      expect(apiKeyActor(await verifyApiKey(adapter, plaintext, clock)).kind).toBe('agent');
    });
  });

  test('a session from before the rule, idle until the enrolment, ends with the rest', async () => {
    let required = false;
    const { auth, id, adapter, enter, phone, confirm } = await world(() => required);
    const attacker = await enter('203.0.113.66');
    expect(attacker.actor.roles).toEqual(['owner']);
    required = true;
    const owner = await enter('203.0.113.1');
    const done = unwrap(await confirm(owner.actor, phone()));
    expect((await caught(() => authenticate(auth, attacker.token)))?.code).toBe(
      'X_UNAUTHENTICATED',
    );
    expect((await adapter.listSessions(id)).map((one) => one.id)).toEqual([done.session.id]);
  });

  // What it does NOT protect against, pinned so the docs that say so stay true: until somebody has
  // enrolled, the password is all this account has, and whoever holds it may be the first.
  test('the first to enrol wins: the attacker’s own phone locks the owner out', async () => {
    const { auth, enter, phone, confirm } = await world(() => true);
    const owner = await enter('203.0.113.1');
    const attacker = await enter('203.0.113.66');
    const done = unwrap(await confirm(attacker.actor, phone()));
    expect(done.actor.roles).toEqual(['owner']);
    // The owner is signed out, and at the next sign-in asked for a code of a phone that is not theirs.
    expect((await caught(() => authenticate(auth, owner.token)))?.code).toBe('X_UNAUTHENTICATED');
    expect((await caught(() => enter('203.0.113.1')))?.code).toBe('X_MFA_REQUIRED');
  });
});

describe('confirmTotpEnrolment', () => {
  test('stores the secret sealed, with codes that work, and answers the session that goes on', async () => {
    const { auth, adapter, clock, id, enter, phone, confirm } = await world(() => true);
    const { actor, session } = await enter('203.0.113.1');
    expect([owesMfaEnrolment(actor), session.mfaSatisfied]).toEqual([true, false]);
    const mine = phone();
    clock.advance(60_000);
    const done = unwrap(await confirm(actor, mine));
    expect(done.session.mfaSatisfied).toBe(true);
    expect(done.session.absoluteExpiresAt).toEqual(session.absoluteExpiresAt);
    expect(done.cookie).toContain(`Max-Age=${30 * 24 * 3600 - 60}`);
    expect(owesMfaEnrolment(done.actor)).toBe(false);
    const user = await adapter.findUserById(id);
    expect(await openTotpSecret(user?.mfaSecret ?? '')).toBe(mine.secret);
    const challenge = (await caught(() => enter('203.0.113.1')))?.meta?.['challenge'];
    const [code = ''] = done.recoveryCodes;
    expect((await completeMfa(auth, String(challenge), code)).actor.roles).toEqual(['owner']);
  });

  test('a wrong code, or one already spent, answers null and changes nothing', async () => {
    const { auth, adapter, id, enter, phone } = await world(() => true);
    const { actor, token } = await enter('203.0.113.1');
    const { secret, code } = phone();
    const wrong = code() === '000000' ? '111111' : '000000';
    expect(await confirmTotpEnrolment(auth, { actor, secret, code: wrong })).toBeNull();
    const posted: { code: string } = JSON.parse('{"code":null}');
    expect(await confirmTotpEnrolment(auth, { actor, secret, code: posted.code })).toBeNull();
    await auth.totpReplay.claim(id, totpStep(auth.clock.now()), auth.clock.now());
    expect(await confirmTotpEnrolment(auth, { actor, secret, code: code() })).toBeNull();
    expect((await adapter.findUserById(id))?.mfaSecret).toBeNull();
    expect((await authenticate(auth, token)).id).toBe(id);
  });

  test('a session that never showed the account’s code cannot swap the phone', async () => {
    const { auth, adapter, id, enter, phone, confirm } = await world(() => true);
    const { actor, session } = await enter('203.0.113.66');
    const owners = phone();
    await saveTotpSecret(auth, id, owners.secret);
    // As a row that outlived the enrolment would be: written by a release, or a script, that swept none.
    await adapter.createSession(session);
    expect((await caught(() => confirm(actor, phone())))?.code).toBe('X_MFA_REQUIRED');
    const { mfaSecret } = (await adapter.findUserById(id)) ?? expect.unreachable('the owner');
    expect(await openTotpSecret(mfaSecret ?? '')).toBe(owners.secret);
  });

  test('two at once: one phone is stored, and no session stands on the other', async () => {
    const { auth, adapter, clock, id, enter, phone, confirm } = await world(() => true);
    const [one, two] = [await enter('203.0.113.1'), await enter('203.0.113.66')];
    const phones = [phone(), phone()] as const;
    // Codes of two neighbouring steps, both good: the replay guard spends one step once per person, and
    // would refuse the second for a reason that is not this one.
    const earlier = totpCode(phones[1].secret, totpStep(clock.now()) - 1);
    const settled = await Promise.allSettled([
      confirm(one.actor, phones[0]),
      confirm(two.actor, { ...phones[1], code: () => earlier }),
    ]);
    // Whoever is told "enrolled" is: the second to write is refused, never told so over the first.
    const enrolled = settled.flatMap((one, index) =>
      one.status === 'fulfilled' && one.value !== null ? [{ index, done: one.value }] : [],
    );
    expect(enrolled).toHaveLength(1);
    const [won] = enrolled;
    // The one session left is the winner's, and so is the phone the account asks for.
    expect((await adapter.listSessions(id)).map((row) => row.id)).toEqual([
      won?.done.session.id ?? 'nobody won',
    ]);
    const { mfaSecret } = (await adapter.findUserById(id)) ?? expect.unreachable('the owner');
    expect(await openTotpSecret(mfaSecret ?? '')).toBe(phones[won?.index ?? 0]?.secret ?? '');
    for (const { token } of [one, two]) {
      expect((await caught(() => authenticate(auth, token)))?.code).toBe('X_UNAUTHENTICATED');
    }
  });

  test('a session written as the secret is about to be ends with the others', async () => {
    const { adapter, id, enter, phone, confirm } = await world(() => true);
    const { actor, session } = await enter('203.0.113.1');
    // One that is past its own look at the account: no second look of the sign-in's will end it.
    beforeFactorWrite(adapter, () =>
      adapter.createSession({ ...session, id: 'late', tokenHash: 'late' }),
    );
    const done = unwrap(await confirm(actor, phone()));
    expect((await adapter.listSessions(id)).map((one) => one.id)).toEqual([done.session.id]);
  });

  test('only for a person in a session of their own: no key, no impersonation, nobody else’s', async () => {
    const { auth, enter, phone, confirm } = await world(() => true);
    const { actor } = await enter('203.0.113.1');
    const { sessionId: _none, ...keyed } = actor;
    const actors: readonly Actor[] = [
      keyed,
      { ...actor, id: 'somebody-else' },
      { ...actor, sessionId: 'no-such-session' },
      { ...actor, onBehalfOf: { actorId: 'support-1', actorKind: 'user' } },
    ];
    for (const other of actors) {
      expect((await caught(() => confirm(other, phone())))?.code).toBe('X_UNAUTHENTICATED');
    }
    expect((await auth.adapter.findUserById(actor.id))?.mfaSecret).toBeNull();
  });

  test('somebody nobody asked may add one too, and it ends their other sessions', async () => {
    const { auth, enter, phone, confirm } = await world();
    const [here, elsewhere] = [await enter('203.0.113.1'), await enter('203.0.113.2')];
    const done = unwrap(await confirm(here.actor, phone()));
    expect((await authenticate(auth, done.token)).roles).toEqual(['owner']);
    expect((await caught(() => authenticate(auth, elsewhere.token)))?.code).toBe(
      'X_UNAUTHENTICATED',
    );
  });
});
