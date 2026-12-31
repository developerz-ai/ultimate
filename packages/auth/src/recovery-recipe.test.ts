// The recovery recipe of wiki/Auth.md, run as an operator pastes it: the page's own SQL and its two
// functions, over the Postgres adapter. Whoever registered the account tries every credential they
// hold, before and after; at the end only the person at the address gets in.

import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { frozenClock, isUltimateError } from '@ultimat3/core';
import * as dbPackage from '@ultimat3/db';
import { outsideTransaction, pgliteClient, raw, setDbClient } from '@ultimat3/db';
import { issueApiKey, verifyApiKey } from './api-keys';
import { type Auth, authenticate, defineAuth, login } from './auth';
import { FAST_PARAMS, PASSWORD } from './auth-fixture';
import type { AuthorizationServer } from './authorization-server';
import {
  authorizeUrl,
  pkce,
  post,
  REDIRECT,
  type ServerFixture,
  serverFixture,
} from './authorization-server-fixture';
import { postgresAuthAdapter } from './builtin-adapter';
import * as authPackage from './index';
import { signInWithLink } from './link-login';
import { generateRecoveryCodes, totpCode, totpStep } from './mfa';
import { completeMfa } from './mfa-challenge';
import { saveTotpSecret } from './mfa-secret';
import type { OAuthProvider } from './oauth';
import { signInWithOAuth } from './oauth-login';
import { profile, tokens } from './oauth-login-fixture';
import type { OAuthProfile } from './oauth-profile';
import {
  registeredOAuthProviders,
  registerOAuthProvider,
  restoreOAuthProviders,
} from './oauth-registry';
import { passkeyLogin } from './passkey-login';
import { hashPassword } from './password';
import { updatePrivileges } from './privileges';
import { disableUser, enableUser } from './revocation';
import { createSession } from './session';
import { softAuthenticator } from './soft-authenticator';
import { AUTH_TABLES } from './tables';
import { defineVerificationPurpose, emailVerification, type VerificationRuntime } from './verify';

const PGLITE_BOOT_MS = 30_000;
const ORIGIN = 'https://app.example.com';
const EMAIL = 'person@example.com';
const ORG = '00000000-0000-7000-8000-0000000000a1';
const SECRET = 'JBSWY3DPEHPK3PXP';
const page = await Bun.file(new URL('../../../wiki/Auth.md', import.meta.url)).text();

/** The page's fenced block that holds `mark`, its list indentation taken off. */
const fenced = (language: string, mark: string): string => {
  const found = [...page.matchAll(/^( *)```(\w+)\n([\s\S]*?)^ *```$/gm)].filter(
    ([, , kind, body]) => kind === language && body?.includes(mark) === true,
  );
  const [only] = found;
  if (only === undefined || found.length > 1) {
    return expect.unreachable(`${found.length} ${language} blocks of wiki/Auth.md hold ${mark}`);
  }
  return (only[3] ?? '').replaceAll(new RegExp(`^${only[1] ?? ''}`, 'gm'), '');
};

interface Recipe {
  closeAndProve(
    auth: Auth,
    mail: VerificationRuntime['mail'],
    id: string,
    closedAt: Date,
    link: (token: string) => string,
    oauth?: AuthorizationServer,
  ): Promise<boolean>;
  reopen(auth: Auth, id: string, closedAt: Date, oauth?: AuthorizationServer): Promise<boolean>;
}

/** The page's functions, their imports answered by this package's own entry and by the database under test. */
const recipe = (): Recipe => {
  const source = fenced('ts', 'export async function closeAndProve');
  const js = new Bun.Transpiler({ loader: 'ts' }).transformSync(source);
  const body = js
    .replaceAll(/import\s*\{([^}]*)\}\s*from\s*"@ultimat3\/(auth|db)";/g, 'const {$1} = $2Package;')
    .replaceAll('export async', 'async');
  const build = new Function(
    'authPackage',
    'dbPackage',
    `${body}\nreturn { closeAndProve, reopen };`,
  );
  return build(authPackage, dbPackage);
};

const signInMail = defineVerificationPurpose({
  name: `recovery-recipe-${crypto.randomUUID()}`,
  template: 'auth.sign-in',
  ttlMs: 3_600_000,
  signIn: true,
});

/** The issuer that made the account, its own domains stated since, as the page says to. */
const MAKER: OAuthProvider = {
  id: 'maker-idp',
  authorizeUrl: 'https://maker.example/authorize',
  tokenUrl: 'https://maker.example/token',
  userInfoUrl: null,
  userEmailsUrl: null,
  issuers: ['https://maker.example'],
  jwksUri: 'https://maker.example/keys',
  scopes: ['openid', 'email'],
  usesPkce: true,
  usesNonce: true,
  clientIdEnv: 'ID',
  clientSecretEnv: 'SECRET',
  emailDomains: ['maker.example'],
};

const postgres = pgliteClient();
const statements = async (sql: string): Promise<void> => {
  for (const one of sql.split(';')) if (one.trim() !== '') await postgres.execute(raw(one));
};
let before: readonly OAuthProvider[];
beforeAll(async () => {
  setDbClient(postgres);
  for (const entry of AUTH_TABLES) await statements(entry);
}, PGLITE_BOOT_MS);
afterAll(async () => {
  setDbClient(undefined);
  await postgres.close();
});
beforeEach(() => {
  before = registeredOAuthProviders();
  registerOAuthProvider(MAKER);
});
afterEach(() => {
  restoreOAuthProviders(before);
});

/** A refresh token the account granted a client of the app's own authorization server. */
async function grantTo(fixture: ServerFixture, subject: string): Promise<string> {
  const { verifier, challenge } = pkce();
  const { clientId } = fixture.client;
  const read = await fixture.server.readRequest(authorizeUrl(clientId, challenge));
  if (!read.ok) return expect.unreachable('the fixture request was refused');
  const back = new URL(await fixture.server.approve({ subject, request: read.request }));
  const { body } = await post(fixture.server, '/oauth/token', {
    grant_type: 'authorization_code',
    code: back.searchParams.get('code') ?? '',
    code_verifier: verifier,
    redirect_uri: REDIRECT,
    client_id: clientId,
  });
  return String(body['access_token']);
}

test(
  'nothing its registrant held opens an account that was closed, proven and reopened',
  async () => {
    const clock = frozenClock('2026-12-23T12:00:00.000Z');
    const adapter = postgresAuthAdapter(postgres, clock);
    const auth = defineAuth({
      adapter,
      clock,
      providers: ['google', MAKER.id],
      password: { minLength: 12, params: FAST_PARAMS },
      rateLimit: { maxAttempts: 1000 },
      passkeys: { rpId: 'example.com', origins: [ORIGIN] },
    });
    const inbox: string[] = [];
    const mail: VerificationRuntime['mail'] = {
      send: async (_template, _to, data) => void inbox.push(String(data['link'])),
    };
    const runtime = { store: adapter, clock, mail };
    const as = async (over: Partial<OAuthProfile>, orgId?: string): Promise<string> => {
      const grants = orgId === undefined ? {} : { grants: { orgId } };
      const done = await signInWithOAuth(auth, {
        profile: profile(over),
        tokens: tokens(),
        ...grants,
      });
      return done.actor.id;
    };

    // The account as its registrant left it, everything a signed-in person can add to it added.
    const id = crypto.randomUUID();
    const createdAt = clock.now();
    await adapter.createUser({
      id,
      email: EMAIL,
      passwordHash: await hashPassword(PASSWORD, FAST_PARAMS),
      orgId: ORG,
      roles: [],
      createdAt,
    });
    for (const provider of [MAKER.id, 'google']) {
      await adapter.linkAccount({
        id: crypto.randomUUID(),
        userId: id,
        provider,
        providerAccountId: 'registrant',
        accessToken: null,
        refreshToken: null,
        expiresAt: null,
        createdAt,
        ...(provider === MAKER.id ? { unprovenEmail: EMAIL } : {}),
      });
    }
    const session = await createSession(auth.sessions, { userId: id, mfaSatisfied: true });
    const key = issueApiKey({ env: 'dev', scopes: ['posts:read'], userId: id, clock });
    await adapter.putApiKey(key.record);
    const passkeys = passkeyLogin(auth);
    const device = await softAuthenticator({ origin: ORIGIN });
    const asked = await passkeys.registerOptions({ userId: id });
    await passkeys.register({ userId: id, response: await device.create(asked) });
    await saveTotpSecret(auth, id, SECRET);
    const recovery = generateRecoveryCodes();
    const unspent = [...recovery.codes];
    await adapter.updateUser(id, { recoveryCodeHashes: recovery.hashes });
    const oauth = await serverFixture();
    const granted = await grantTo(oauth, id);

    /** The password's own answer: the account's second factor, as a challenge to finish. */
    const challenge = async (): Promise<string> => {
      const error = await login(auth, { email: EMAIL, password: PASSWORD }).catch(
        (e: unknown) => e,
      );
      const sealed = isUltimateError(error) ? error.meta?.['challenge'] : undefined;
      return typeof sealed === 'string' ? sealed : expect.unreachable(`no challenge: ${error}`);
    };
    // Asked for while the password still worked, and finished later: one per attempt below.
    const pending: string[] = [];
    for (let one = 0; one < 6; one += 1) pending.push(await challenge());
    const finish = async (code: string): Promise<string> =>
      (await completeMfa(auth, pending.shift() ?? '', code)).actor.id;

    const doors: Readonly<Record<string, () => Promise<string | null | undefined>>> = {
      session: async () => (await authenticate(auth, session.token)).id,
      'api key': async () => (await verifyApiKey(adapter, key.plaintext, clock)).owner?.id,
      passkey: async () => {
        const response = await device.get(await passkeys.loginOptions());
        return (await passkeys.login({ response })).actor.id;
      },
      password: async () => (await login(auth, { email: EMAIL, password: PASSWORD })).actor.id,
      'authenticator code': () => finish(totpCode(SECRET, totpStep(clock.now()))),
      'recovery code': () => finish(unspent.pop() ?? ''),
      'the issuer that made it': () => {
        const { emailDomains } = MAKER;
        const over = { provider: MAKER.id, email: EMAIL, emailVerified: false, emailDomains };
        return as({ ...over, providerAccountId: 'registrant' }, ORG);
      },
      'a provider they connected': () =>
        as({ provider: 'google', providerAccountId: 'registrant', email: 'other@example.net' }),
      'a grant of the authorization server': async () =>
        (await oauth.server.resolve(granted))?.subject,
    };
    /** Refused for the second factor alone: the door is open, and `finish` is the rest of the way. */
    const owed = (error: unknown): string | null =>
      isUltimateError(error) && error.code === 'X_MFA_REQUIRED' ? id : null;
    /** The doors that open THIS account: a sign-in that lands on another one is not a way in. */
    const open = async (): Promise<readonly string[]> => {
      clock.advance(31_000);
      const found: string[] = [];
      for (const [door, enter] of Object.entries(doors)) {
        if ((await enter().catch(owed)) === id) found.push(door);
      }
      return found;
    };
    expect(await open()).toEqual(Object.keys(doors));

    // Under way as the account is closed: past every check while it was open, and stored after it.
    const [reached, go] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const put = adapter.putPasskey.bind(adapter);
    Reflect.set(adapter, 'putPasskey', async (...row: Parameters<typeof put>) => {
      reached.resolve();
      await go.promise;
      return await put(...row);
    });
    const second = await softAuthenticator({ origin: ORIGIN });
    const offered = await passkeys.registerOptions({ userId: id });
    const late = passkeys.register({ userId: id, response: await second.create(offered) });
    await reached.promise;
    const third = await softAuthenticator({ origin: ORIGIN });
    const spare = await third.create(await passkeys.registerOptions({ userId: id }));
    /** The passkey in use the moment a passkey is looked for, which is after the closing and before its end. */
    let usedMeanwhile: unknown = 'the recipe looked for no passkey';
    const list = adapter.listPasskeys.bind(adapter);
    Reflect.set(adapter, 'listPasskeys', async (of: string) => {
      Reflect.set(adapter, 'listPasskeys', list);
      usedMeanwhile = await doors['passkey']?.().catch(() => 'refused');
      return await list(of);
    });

    const { closeAndProve, reopen } = recipe();
    const closedAt = clock.now();
    const link = (token: string): string => token;
    expect(await closeAndProve(auth, mail, id, closedAt, link, oauth.server)).toBe(true);
    expect(usedMeanwhile).toBe('refused');
    expect(await open()).toEqual([]);
    // Added while it is closed: refused. Added by the request that was under way: there, for now.
    const refused = await passkeys.register({ userId: id, response: spare }).catch(() => 'refused');
    expect(refused).toBe('refused');
    go.resolve();
    await late;
    expect(await adapter.listPasskeys(id)).toHaveLength(1);
    await statements(fenced('sql', 'delete from x_accounts').replaceAll('<id>', id));
    await emailVerification.consume(runtime, { identifier: EMAIL, token: inbox.at(-1) ?? '' });
    expect(await reopen(auth, id, closedAt, oauth.server)).toBe(true);
    expect(await open()).toEqual([]);
    const response = await second.get(await passkeys.loginOptions());
    expect(await passkeys.login({ response }).catch(() => 'refused')).toBe('refused');
    expect(await adapter.listSessions(id)).toEqual([]);

    // The person at the address: by their own provider, by a mailed link, and by a password reset.
    expect(await as({ provider: 'google', providerAccountId: 'person', email: EMAIL })).toBe(id);
    const { token } = await signInMail.issue(runtime, { identifier: EMAIL, locale: 'en' });
    const mailed = { purpose: signInMail.name, identifier: EMAIL, token };
    expect((await signInWithLink(auth, mailed)).actor.id).toBe(id);
    await updatePrivileges(auth, id, {
      passwordHash: await hashPassword('their-own-pass-42', FAST_PARAMS),
    });
    expect((await login(auth, { email: EMAIL, password: 'their-own-pass-42' })).actor.id).toBe(id);
  },
  PGLITE_BOOT_MS,
);

// The clock stands still: an admin's disable is of the very millisecond the recovery closed the account in.
test('an admin who disables the account wins: before it is closed, while it is, and as it opens', async () => {
  const clock = frozenClock('2026-12-24T12:00:00.000Z');
  const adapter = postgresAuthAdapter(postgres, clock);
  const auth = defineAuth({ adapter, clock });
  const [id, passwordHash] = [crypto.randomUUID(), 'whoever-was-in-set-it'];
  const row = { id, email: `${id}@example.com`, passwordHash, orgId: ORG, roles: [] };
  await adapter.createUser({ ...row, createdAt: clock.now() });
  const sent: string[] = [];
  const mail: VerificationRuntime['mail'] = { send: async (_, to) => void sent.push(to) };
  const { closeAndProve, reopen } = recipe();
  const closedAt = clock.now();
  const close = () => closeAndProve(auth, mail, id, closedAt, (token) => token);
  const disable = () => disableUser(auth, id, 'reported');
  const now = async () => await adapter.findUserById(id);

  await disable();
  expect(await close()).toBe(false);
  expect(sent).toEqual([]);
  await enableUser(auth, id);
  // Its own closing is no other's: called again after a mail that failed, it goes on.
  for (const mailed of [1, 2]) {
    expect(await close()).toBe(true);
    expect(sent).toHaveLength(mailed);
  }

  await disable();
  expect(await reopen(auth, id, closedAt)).toBe(false);
  expect(await now()).toMatchObject({ disabledAt: closedAt, passwordHash });

  await enableUser(auth, id);
  expect(await close()).toBe(true);
  const list = adapter.listPasskeys.bind(adapter);
  let disabling: Promise<unknown> | undefined;
  Reflect.set(adapter, 'listPasskeys', async (of: string) => {
    Reflect.set(adapter, 'listPasskeys', list);
    // On a connection of the admin's own: it waits for the account, and writes after this.
    disabling = outsideTransaction(disable);
    return await list(of);
  });
  expect(await reopen(auth, id, closedAt)).toBe(true);
  await (disabling ?? expect.unreachable('the recipe looked for no passkey'));
  expect(await now()).toMatchObject({ disabledAt: closedAt, passwordHash: null });

  await enableUser(auth, id);
  expect(await close()).toBe(true);
  expect(await reopen(auth, id, closedAt)).toBe(true);
  expect(await now()).toMatchObject({ disabledAt: null, passwordHash: null });
});

test('an admin who opened it meanwhile: a late reopen ends nothing the person has since', async () => {
  const clock = frozenClock('2026-12-25T12:00:00.000Z');
  const adapter = postgresAuthAdapter(postgres, clock);
  const auth = defineAuth({ adapter, clock });
  const [id, passwordHash] = [crypto.randomUUID(), 'their-own'];
  const row = { id, email: `${id}@example.com`, passwordHash, orgId: ORG, roles: [] };
  await adapter.createUser({ ...row, createdAt: clock.now() });
  const { closeAndProve, reopen } = recipe();
  const [closedAt, mail] = [clock.now(), { send: async () => {} }];
  expect(await closeAndProve(auth, mail, id, closedAt, (token) => token)).toBe(true);

  await enableUser(auth, id);
  const { token } = await createSession(auth.sessions, { userId: id });
  const key = issueApiKey({ env: 'dev', scopes: ['posts:read'], userId: id, clock });
  await adapter.putApiKey(key.record);
  expect(await reopen(auth, id, closedAt)).toBe(false);
  expect((await authenticate(auth, token)).id).toBe(id);
  expect((await verifyApiKey(adapter, key.plaintext, clock)).owner?.id).toBe(id);
  expect((await adapter.findUserById(id))?.passwordHash).toBe(passwordHash);
});
