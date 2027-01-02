// An authenticator taken off while somebody changes the account, on a real server: what `mfa.requiredFor` was
// asked about is what is written over, and where the two never meet nothing is written at all.
//
// Skips unless `TEST_DATABASE_URL` is set. It works in a database of its own, dropped at the end.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { type PostgresClient, sql } from '@ultimat3/db';
import type { AuthAdapter } from './adapter';
import { type Auth, authenticate, defineAuth, login } from './auth';
import { adapterWith, FAST_PARAMS, PASSWORD } from './auth-fixture';
import { postgresAuthAdapter } from './builtin-adapter';
import { AuthError } from './errors';
import {
  LIVE_SETUP_MS,
  LIVE_URL,
  type LiveDatabase,
  liveDatabase,
  refusal,
} from './live-database-fixture';
import { totpCode, totpStep } from './mfa';
import { owesMfaEnrolment } from './mfa-enrolment';
import { hashPassword } from './password';
import { beforeFactorWrite } from './second-factor-fixture';
import { confirmTotpEnrolment, removeTotpEnrolment } from './totp-enrolment';

const SECRET = 'JBSWY3DPEHPK3PXP';

describe.skipIf(LIVE_URL === '')('live · an authenticator taken off while a role comes', () => {
  let db: LiveDatabase;
  let signing: PostgresClient;
  let adapter: AuthAdapter;
  let auth: Auth;
  let passwordHash: string;
  let email: string;
  let id: string;

  beforeAll(async () => {
    db = await liveDatabase('remove_race');
    signing = db.connect('sign-in');
    adapter = postgresAuthAdapter(signing);
    auth = defineAuth({
      adapter,
      password: { params: FAST_PARAMS },
      mfa: { requiredFor: () => true },
    });
    passwordHash = await hashPassword(PASSWORD, FAST_PARAMS);
  }, LIVE_SETUP_MS);
  afterAll(async () => {
    await db.drop();
  });
  beforeEach(async () => {
    id = crypto.randomUUID();
    email = `${id}@corp.test`;
    const row = { id, email, passwordHash, orgId: null, roles: ['owner'], createdAt: new Date() };
    await adapter.createUser(row);
  });

  const signIn = () => login(auth, { email, password: PASSWORD });
  const live = async () => (await adapter.listSessions(id)).map((session) => session.id);

  // The rule is asked before the write, which is held to the row it was asked about, to the millisecond a row is read at.
  test('taken off while a role comes, the rule is asked about the row that is written', async () => {
    const code = totpCode(SECRET, totpStep(auth.clock.now()));
    const { actor: signedIn } = await signIn();
    const first = await confirmTotpEnrolment(auth, { actor: signedIn, secret: SECRET, code });
    const { actor, recoveryCodes } = first ?? expect.unreachable('the code was right');
    await signing.execute(
      sql`update x_users set email_verified_at = '2026-01-02T03:04:05.678999Z' where id = ${id}`,
    );
    const asked: string[] = [];
    const ruled = (during: () => Promise<unknown>): Auth => {
      const own = postgresAuthAdapter(signing);
      beforeFactorWrite(own, during);
      return defineAuth({
        adapter: own,
        password: { params: FAST_PARAMS },
        mfa: {
          requiredFor: ({ roles }) => {
            asked.push(roles.join());
            return roles.includes('admin');
          },
        },
      });
    };
    const promoted = ruled(() => adapter.updateUser(id, { roles: ['admin'] }));
    const done = await removeTotpEnrolment(promoted, {
      actor,
      currentCode: recoveryCodes[0] ?? '',
    });
    const { session, actor: held } = done ?? expect.unreachable('there was one to take off');
    expect(asked).toEqual(['owner', 'admin']);
    expect(owesMfaEnrolment(held)).toBe(true);
    expect((await adapter.getSession(session.id))?.mfaSatisfied).toBe(false);
    expect(await adapter.findUserById(id)).toMatchObject({ mfaSecret: null, roles: ['admin'] });
  });

  test('taken off while a role comes before every write, nothing is: their phone, their codes and their session stay', async () => {
    const code = totpCode(SECRET, totpStep(auth.clock.now()));
    const first = await confirmTotpEnrolment(auth, {
      actor: (await signIn()).actor,
      secret: SECRET,
      code,
    });
    const { actor, recoveryCodes, session, token } = first ?? expect.unreachable('it was right');
    const before = await adapter.findUserById(id);
    const own = postgresAuthAdapter(signing);
    // The rule's own lookup fails for the last role that comes: asked after the write, it left nobody signed in.
    const comes = ['editor', 'author', 'owner', 'admin'];
    let writes = 0;
    const raced = adapterWith(own, {
      replaceSecondFactor: async (
        ...change: Parameters<Required<AuthAdapter>['replaceSecondFactor']>
      ) => {
        await adapter.updateUser(id, { roles: [comes[writes] ?? 'admin'] });
        writes += 1;
        return await own.replaceSecondFactor(...change);
      },
    });
    const ruled = defineAuth({
      adapter: raced,
      password: { params: FAST_PARAMS },
      mfa: {
        requiredFor: ({ roles }) => {
          if (!roles.includes('admin')) return false;
          throw new AuthError({ code: 'X_CONFIG_INVALID', cause: 'a fixture', fix: 'none' });
        },
      },
    });
    const removing = { actor, currentCode: recoveryCodes[0] ?? '' };
    expect(await refusal(removeTotpEnrolment(ruled, removing))).toBe('X_MFA_REQUIRED');
    expect(writes).toBe(comes.length);
    expect(await adapter.findUserById(id)).toEqual({
      ...(before ?? expect.unreachable('they are there')),
      roles: ['admin'],
    });
    expect(await live()).toEqual([session.id]);
    expect((await authenticate(auth, token)).id).toBe(id);
  });
});
