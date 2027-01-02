// The write that ends a person's sessions with the password or the factor they were opened on, on a real server:
// inside a transaction of the app's, beside one and in none. It waits for no transaction it is called in, and what
// was signed in before it is over with its COMMIT, whether or not the process lives to send anything after.
//
// Skips unless `TEST_DATABASE_URL` is set. It works in a database of its own, dropped at the end.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  type DbTx,
  type IsolationLevel,
  type PostgresClient,
  raw,
  sql,
  withTransaction,
} from '@ultimat3/db';
import type { AuthAdapter, AuthUser } from './adapter';
import { type Auth, authenticate, defineAuth, type LoginResult, login } from './auth';
import { FAST_PARAMS, PASSWORD } from './auth-fixture';
import { postgresAuthAdapter } from './builtin-adapter';
import {
  gate,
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
import { completeMfa } from './mfa-challenge';
import { mfaChallengeOf } from './mfa-handoff';
import { saveTotpSecret } from './mfa-secret';
import { hashPassword } from './password';
import { updatePrivileges } from './privileges';
import { disableUser, enableUser } from './revocation';
import { onSessionEvent } from './session-events';
import { confirmTotpEnrolment } from './totp-enrolment';

const SECRET = 'JBSWY3DPEHPK3PXP';
const NEW_PASSWORD = 'the-new-password-43';

const over = (adapter: AuthAdapter, required = false): Auth =>
  defineAuth({
    adapter,
    password: { params: FAST_PARAMS },
    ...(required ? { mfa: { requiredFor: () => true } } : {}),
  });

describe.skipIf(LIVE_URL === '')('live · one write ends the sessions before it', () => {
  let db: LiveDatabase;
  let app: PostgresClient;
  let elsewhere: PostgresClient;
  let auth: Auth;
  let passwordHash: string;
  let newHash: string;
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
    newHash = await hashPassword(NEW_PASSWORD, FAST_PARAMS);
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

    test('of somebody who signed in there too: the session that showed the code stands', async () => {
      const token = await withTransaction(
        async (tx) => {
          const own = over(adapterFor(tx));
          const { actor } = await signIn(own);
          const code = totpCode(SECRET, totpStep(own.clock.now()));
          return (await confirmTotpEnrolment(own, { actor, secret: SECRET, code }))?.token ?? '';
        },
        { client: app },
      );
      // real-clock: another process's time, the server's: longer than the sign-in's own look after the commit
      await Bun.sleep(100);
      expect((await authenticate(auth, token)).id).toBe(id);
      expect(await live()).toHaveLength(1);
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
  });

  // A form submitted twice: the second waits for the first, on a snapshot older than the session it kept.
  test('two password changes at once from one session: it goes on, and both are answered', async () => {
    const kept = (on: PostgresClient) =>
      defineAuth({
        adapter: postgresAuthAdapter(on),
        password: { params: FAST_PARAMS },
        session: { rotateOnPrivilegeChange: false },
      });
    const [mine, other] = [await signIn(), await signIn()];
    const held = await openTransaction(elsewhere, (tx) =>
      tx.query(sql`select id from x_users where id = ${id} for update`),
    );
    const change = () => updatePrivileges(kept(app), id, { passwordHash: newHash }, mine.session);
    const both = Promise.all([change(), change()]);
    const waiting = async () =>
      ((
        await elsewhere.one<{ readonly n: number }>(
          raw(
            "select count(*)::int as n from pg_stat_activity where application_name = 'app' and wait_event_type = 'Lock'",
          ),
        )
      )?.n ?? 0) === 2;
    expect(await until(waiting)).toBe(true);
    await held.end();
    expect((await both).map(({ sessionsRevoked }) => sessionsRevoked).sort()).toEqual([0, 1]);
    expect((await authenticate(auth, mine.token)).id).toBe(id);
    expect(await refusal(authenticate(auth, other.token))).toBe('X_UNAUTHENTICATED');
  });

  // Whoever keeps one session has to take it in its turn: taken last, each of the two held what the other waited
  // for, and Postgres broke one off.
  test('a password change beside a sign-out everywhere: one waits for the other, and both are answered', async () => {
    const [mine, other] = [await signIn(), await signIn()];
    const ends = (tx: DbTx, one: string) =>
      tx.execute(sql`delete from x_sessions where id = ${one}`);
    const [taken, go] = [gate(), gate()];
    // Row by row, as one DELETE over the person's sessions takes them: the older first.
    const sweep = withTransaction(
      async (tx) => {
        await ends(tx, mine.session.id);
        taken.open();
        await go.opened;
        await ends(tx, other.session.id);
      },
      { client: elsewhere },
    );
    await taken.opened;
    const change = refusal(
      updatePrivileges(over(postgresAuthAdapter(app)), id, { passwordHash: newHash }, mine.session),
    );
    expect(await untilBlocked(elsewhere, 'app')).toBe(true);
    go.open();
    await sweep;
    // The session it was to keep was signed out meanwhile, so there is none to renew. The password is the new one.
    expect(await change).toBe('X_UNAUTHENTICATED');
    expect((await auth.adapter.findUserById(id))?.passwordHash).toBe(newHash);
    expect(await live()).toEqual([]);
  });

  describe('a sign-in stored in the very moment of the write is over with the rest', () => {
    interface Change {
      write(on: Auth, actor: LoginResult['actor']): Promise<unknown>;
      /** Whether it is committed, as anybody else sees it. */
      stored(user: AuthUser | null): boolean;
      /** What an admin does next, for one that closed the account. */
      undo?(): Promise<unknown>;
      /** A sign-in on what the account holds now. */
      signInAfter(): Promise<LoginResult>;
    }
    const code = (steps = 0) => totpCode(SECRET, totpStep(auth.clock.now()) + steps);
    const changes: Readonly<Record<string, Change>> = {
      'a new password': {
        write: (on) => updatePrivileges(on, id, { passwordHash: newHash }),
        stored: (user) => user?.passwordHash === newHash,
        signInAfter: () => login(auth, { email, password: NEW_PASSWORD }),
      },
      'a disable, enabled again': {
        write: (on) => disableUser(on, id, 'incident'),
        stored: (user) => (user?.disabledAt ?? null) !== null,
        undo: () => enableUser(auth, id),
        signInAfter: () => signIn(),
      },
      'an authenticator': {
        write: (on, actor) => confirmTotpEnrolment(on, { actor, secret: SECRET, code: code() }),
        stored: (user) => (user?.mfaSecret ?? null) !== null,
        signInAfter: async () => {
          const owed = mfaChallengeOf(await signIn().catch((error: unknown) => error));
          return await completeMfa(auth, owed ?? '', code(1));
        },
      },
    };
    /** `app`, its clean-up after the write sent only on `go`: a process that died sends none, a slow one is late. */
    const slow = (go: Promise<void>): PostgresClient =>
      new Proxy(app, {
        get(target, key) {
          const member: unknown = Reflect.get(target, key, target);
          if (typeof member !== 'function') return member;
          if (key !== 'query') return member.bind(target);
          return async (statement: Parameters<PostgresClient['query']>[0]) => {
            if (statement.text.includes('and not (coalesce(s.user_epoch')) await go;
            return await target.query(statement);
          };
        },
      });
    type Way = (client: PostgresClient, run: (on: AuthAdapter) => Promise<unknown>) => unknown;
    const inside =
      (isolation: IsolationLevel): Way =>
      (client, run) =>
        withTransaction((tx) => run(postgresAuthAdapter(tx)), { client, isolation });
    const ways: Readonly<Record<string, Way>> = {
      'in no transaction': (client, run) => run(postgresAuthAdapter(client)),
      'in a read committed one': inside('read committed'),
      'in a repeatable read one': inside('repeatable read'),
      'beside one, by a pinned adapter': (client, run) =>
        withTransaction(() => run(postgresAuthAdapter(client)), { client: app }),
    };

    test.each(
      Object.keys(changes).flatMap((what) => Object.keys(ways).map((way) => [what, way] as const)),
    )('%s, %s: nobody has to look again, and nobody new is signed out', async (what, way) => {
      const change = changes[what] ?? expect.unreachable(what);
      const [mine, before] = [await signIn(), await signIn()];
      // Held there, the write has taken its snapshot of the sessions, and cannot see the next one.
      const held = await openTransaction(elsewhere, (tx) =>
        tx.query(sql`select id from x_sessions where id = ${before.session.id} for update`),
      );
      const cleanUp = gate();
      const run = (on: AuthAdapter) => change.write(over(on), mine.actor);
      const done = Promise.resolve(ways[way]?.(slow(cleanUp.opened), run));
      expect(await untilBlocked(elsewhere, 'app')).toBe(true);
      const late = await signIn();
      await held.end();
      const stored = async () => change.stored(await auth.adapter.findUserById(id));
      expect(await until(stored)).toBe(true);
      await change.undo?.();

      // As a process that died with its COMMIT leaves it: the row of the late one is there, and is nobody's.
      const row = sql`select id from x_sessions where id = ${late.session.id}`;
      expect(await elsewhere.query(row)).toHaveLength(1);
      for (const { token } of [before, late]) {
        expect(await refusal(authenticate(auth, token))).toBe('X_UNAUTHENTICATED');
      }
      expect(await live()).not.toContain(late.session.id);

      // As a slow one leaves it: whoever signs in on what the account holds now is not swept with it.
      const { session, token } = await change.signInAfter();
      const ended: string[] = [];
      const release = onSessionEvent((event) => {
        if (event.kind === 'ended') ended.push(event.sessionId);
      });
      try {
        cleanUp.open();
        await done;
        expect(await until(async () => (await elsewhere.query(row)).length === 0)).toBe(true);
      } finally {
        release();
      }
      // A device signed up on it since `ended-for-user` was said, inside the transaction, hears of it here.
      expect(ended).toEqual([late.session.id]);
      expect(await live()).toContain(session.id);
      expect((await authenticate(auth, token)).id).toBe(id);
    });
  });
});
