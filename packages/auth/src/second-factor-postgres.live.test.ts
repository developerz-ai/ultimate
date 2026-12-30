// A second factor stored inside a transaction of the app's, and what the app does to the same account before
// and after it there: on a real server, for an adapter that is in the transaction and for one pinned to the pool
// it was opened on, whose statements go beside it. Neither may end up waiting for the transaction it is called in.
//
// Skips unless `TEST_DATABASE_URL` is set. It works in a database of its own, dropped at the end.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { type DbTx, type PostgresClient, raw, sql, withTransaction } from '@ultimat3/db';
import type { AuthAdapter } from './adapter';
import { type Auth, authenticate, defineAuth, login } from './auth';
import { FAST_PARAMS, PASSWORD } from './auth-fixture';
import { postgresAuthAdapter } from './builtin-adapter';
import {
  LIVE_SETUP_MS,
  LIVE_URL,
  type LiveDatabase,
  liveDatabase,
  openTransaction,
  refusal,
  rollBack,
  until,
  untilBlocked,
} from './live-database-fixture';
import { totpCode, totpStep } from './mfa';
import { saveTotpSecret } from './mfa-secret';
import { hashPassword } from './password';
import { updatePrivileges } from './privileges';
import { confirmTotpEnrolment } from './totp-enrolment';

const SECRET = 'JBSWY3DPEHPK3PXP';

const over = (adapter: AuthAdapter, required = false): Auth =>
  defineAuth({
    adapter,
    password: { params: FAST_PARAMS },
    ...(required ? { mfa: { requiredFor: () => true } } : {}),
  });

describe.skipIf(LIVE_URL === '')('live · a second factor stored inside a transaction', () => {
  let db: LiveDatabase;
  let app: PostgresClient;
  let elsewhere: PostgresClient;
  let auth: Auth;
  let passwordHash: string;
  let email: string;
  let id: string;

  beforeAll(async () => {
    db = await liveDatabase('factor_tx');
    app = db.connect('app');
    elsewhere = db.connect('elsewhere');
    auth = over(postgresAuthAdapter(elsewhere));
    await app.execute(
      raw('create table app_audit (user_id uuid not null references x_users (id))'),
    );
    passwordHash = await hashPassword(PASSWORD, FAST_PARAMS);
  }, LIVE_SETUP_MS);
  afterAll(async () => {
    await db.drop();
  });
  beforeEach(async () => {
    id = crypto.randomUUID();
    email = `${id}@corp.test`;
    const row = { id, email, passwordHash, orgId: null, roles: ['owner'], createdAt: new Date() };
    await auth.adapter.createUser(row);
  });

  const signIn = (on: Auth = auth) => login(on, { email, password: PASSWORD });
  const enrol = async (on: Auth) => {
    const { actor } = await signIn();
    const code = totpCode(SECRET, totpStep(on.clock.now()));
    return () => confirmTotpEnrolment(on, { actor, secret: SECRET, code });
  };
  const live = async () => (await auth.adapter.listSessions(id)).map((session) => session.id);
  const named = (tx: DbTx) => tx.execute(sql`insert into app_audit (user_id) values (${id})`);

  describe.each<[string, (tx: DbTx) => AuthAdapter]>([
    ['in the transaction', (tx) => postgresAuthAdapter(tx)],
    ['pinned to the pool it is open on', () => postgresAuthAdapter(app)],
  ])('by an adapter %s', (_name, adapterFor) => {
    test('and then a role given to the same person: both are stored', async () => {
      await withTransaction(
        async (tx) => {
          const own = over(adapterFor(tx));
          expect(await (await enrol(own))()).not.toBeNull();
          await updatePrivileges(own, id, { roles: ['admin'] });
        },
        { client: app },
      );
      const user = await auth.adapter.findUserById(id);
      expect([user?.mfaSecret === null, user?.roles]).toEqual([false, ['admin']]);
    });

    test('by the bare write, and then a role: both are stored, and nobody is signed in', async () => {
      await signIn();
      await withTransaction(
        async (tx) => {
          const own = over(adapterFor(tx), true);
          await saveTotpSecret(own, id, SECRET);
          await updatePrivileges(own, id, { roles: ['admin'] });
        },
        { client: app },
      );
      const user = await auth.adapter.findUserById(id);
      expect([user?.mfaSecret === null, user?.roles]).toEqual([false, ['admin']]);
      expect(await auth.adapter.listSessions(id)).toEqual([]);
    });

    test('and then a sign-in of theirs: it is asked for the code', async () => {
      await withTransaction(
        async (tx) => {
          const own = over(adapterFor(tx));
          expect(await (await enrol(own))()).not.toBeNull();
          expect(await refusal(signIn(own))).toBe('X_MFA_REQUIRED');
        },
        { client: app },
      );
      expect(await auth.adapter.listSessions(id)).toHaveLength(1);
    });

    test('after a row of the app’s that names the account: it waits for nobody', async () => {
      await withTransaction(
        async (tx) => {
          const confirm = await enrol(over(adapterFor(tx)));
          await named(tx);
          expect(await confirm()).not.toBeNull();
        },
        { client: app },
      );
      expect((await auth.adapter.findUserById(id))?.mfaSecret).not.toBeNull();
    });
  });

  describe('by a pinned adapter, whose write is not the transaction’s', () => {
    test('it stands whatever becomes of that one, as the adapter’s other writes do', async () => {
      const undone = withTransaction(
        async () => {
          expect(await (await enrol(over(postgresAuthAdapter(app))))()).not.toBeNull();
          throw rollBack();
        },
        { client: app },
      );
      expect(await refusal(undone)).toBe('X_AUTH_WRITE_FAILED');
      expect((await auth.adapter.findUserById(id))?.mfaSecret).not.toBeNull();
    });

    // It waits for no sign-in there, so it looks again: this one is past its own look at the account, and stored
    // after the write began.
    test('a sign-in stored while it writes ends right after it', async () => {
      const other = await signIn();
      const held = await openTransaction(elsewhere, (tx) =>
        tx.query(sql`select id from x_sessions where id = ${other.session.id} for update`),
      );
      const enrolled = withTransaction(
        async () => await (await enrol(over(postgresAuthAdapter(app))))(),
        { client: app },
      );
      expect(await untilBlocked(elsewhere, 'app')).toBe(true);
      const late = await signIn();
      await held.end();
      const done = (await enrolled) ?? expect.unreachable('the code was the right one');
      expect(await until(async () => (await live()).length === 1)).toBe(true);
      expect(await live()).toEqual([done.session.id]);
      expect(await refusal(authenticate(auth, late.token))).toBe('X_UNAUTHENTICATED');
    });
  });
});
