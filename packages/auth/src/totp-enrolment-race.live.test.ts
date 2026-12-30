// An enrolment inside an app's own transaction (its audit row beside it), and a sign-in with the
// password alone landing while it is open: on a real server and two connections. The sign-in waits for it.
// Once it commits, no session is left but the one that showed the code; rolled back, nobody was enrolled
// and nobody ends.
//
// Skips unless `TEST_DATABASE_URL` is set. It works in a database of its own, dropped at the end.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { type DbTx, type PostgresClient, withTransaction } from '@ultimat3/db';
import type { AuthAdapter } from './adapter';
import { type Auth, authenticate, defineAuth, type LoginResult, login } from './auth';
import { adapterWith, FAST_PARAMS, PASSWORD } from './auth-fixture';
import { postgresAuthAdapter } from './builtin-adapter';
import {
  gate,
  heldBefore,
  LIVE_SETUP_MS,
  LIVE_URL,
  type LiveDatabase,
  liveDatabase,
  openTransaction,
  refusal,
  until,
  untilBlocked,
} from './live-database-fixture';
import { enrolTotp, totpCode, totpStep } from './mfa';
import { openTotpSecret, saveTotpSecret } from './mfa-secret';
import { hashPassword } from './password';
import { beforeFactorWrite } from './second-factor-fixture';
import { newSession, replacing } from './session';
import { type ConfirmedTotpEnrolment, confirmTotpEnrolment } from './totp-enrolment';

const SECRET = 'JBSWY3DPEHPK3PXP';

const over = (adapter: AuthAdapter): Auth =>
  defineAuth({ adapter, password: { params: FAST_PARAMS }, mfa: { requiredFor: () => true } });

describe.skipIf(LIVE_URL === '')('live · a sign-in in flight during an enrolment', () => {
  let db: LiveDatabase;
  let enrolling: PostgresClient;
  let signing: PostgresClient;
  let adapter: AuthAdapter;
  let auth: Auth;
  let passwordHash: string;
  let email: string;
  let id: string;

  beforeAll(async () => {
    db = await liveDatabase('enrol_race');
    enrolling = db.connect('enrol');
    signing = db.connect('sign-in');
    adapter = postgresAuthAdapter(signing);
    auth = over(adapter);
    passwordHash = await hashPassword(PASSWORD, FAST_PARAMS);
  }, LIVE_SETUP_MS);
  afterAll(async () => {
    await db.drop();
  });
  const person = async (): Promise<void> => {
    id = crypto.randomUUID();
    email = `${id}@corp.test`;
    const row = { id, email, passwordHash, orgId: null, roles: ['owner'], createdAt: new Date() };
    await adapter.createUser(row);
  };
  beforeEach(person);

  const signIn = (on: Auth = auth) => login(on, { email, password: PASSWORD });
  const live = async () => (await adapter.listSessions(id)).map((session) => session.id);

  /** Begun while `open` holds the account, and what it is answered once that has ended. */
  const signInBeside = async (open: { end(): Promise<void> }, on: Auth = auth) => {
    const answer = refusal(signIn(on));
    expect(await untilBlocked(enrolling, 'sign-in')).toBe(true);
    await open.end();
    return await answer;
  };

  test('one begun while the enrolment is still inside its transaction is asked for the code', async () => {
    const { actor } = await signIn();
    let done: ConfirmedTotpEnrolment | null = null;
    const open = await openTransaction(enrolling, async (tx) => {
      const own = over(postgresAuthAdapter(tx));
      const code = totpCode(SECRET, totpStep(own.clock.now()));
      done = await confirmTotpEnrolment(own, { actor, secret: SECRET, code });
    });
    expect(await signInBeside(open)).toBe('X_MFA_REQUIRED');
    const { session, token: kept } =
      (done as ConfirmedTotpEnrolment | null) ?? expect.unreachable('the code was the right one');
    expect(await live()).toEqual([session.id]);
    expect((await authenticate(auth, kept)).roles).toEqual(['owner']);
  });

  test('so is one begun during the bare write, which keeps nobody', async () => {
    const open = await openTransaction(enrolling, (tx) =>
      saveTotpSecret(over(postgresAuthAdapter(tx)), id, SECRET),
    );
    expect(await signInBeside(open)).toBe('X_MFA_REQUIRED');
    expect(await live()).toEqual([]);
  });

  test('one whose session is written after the enrolment is asked for the code', async () => {
    const held = heldBefore(adapter, 'createSession');
    const attempt = refusal(signIn(over(held.adapter)));
    await held.arrived;
    await saveTotpSecret(over(postgresAuthAdapter(enrolling)), id, SECRET);
    held.release();
    expect(await attempt).toBe('X_MFA_REQUIRED');
    expect(await live()).toEqual([]);
  });

  test('no rule names them: somebody who repeats login() all the while is left with nothing', async () => {
    const plain = defineAuth({ adapter, password: { params: FAST_PARAMS } });
    const owned = defineAuth({
      adapter: postgresAuthAdapter(enrolling),
      password: { params: FAST_PARAMS },
    });
    for (let trial = 0; trial < 12; trial += 1) {
      await person();
      const { actor } = await signIn(plain);
      const lifted: LoginResult[] = [];
      let on = true;
      const loops = [0, 1, 2].map(async () => {
        while (on) {
          const got = await signIn(plain).catch(() => null);
          if (got !== null) lifted.push(got);
        }
      });
      let done: ConfirmedTotpEnrolment | null;
      try {
        expect(await until(async () => lifted.length > 0)).toBe(true);
        const { secret } = enrolTotp(owned, { account: email });
        const code = totpCode(secret, totpStep(owned.clock.now()));
        done = await confirmTotpEnrolment(owned, { actor, secret, code });
      } finally {
        on = false;
        await Promise.all(loops);
      }
      expect(await live()).toEqual([done?.session.id ?? 'the code was the right one']);
      const last = lifted.at(-1) ?? expect.unreachable('a sign-in came before the enrolment');
      expect(await refusal(authenticate(plain, last.token))).toBe('X_UNAUTHENTICATED');
    }
  }, 60_000);

  const plainly = (on: AuthAdapter) =>
    defineAuth({ adapter: on, password: { params: FAST_PARAMS } });
  const enrolIn = (tx: DbTx, actor: LoginResult['actor']) => {
    const own = plainly(postgresAuthAdapter(tx));
    const code = totpCode(SECRET, totpStep(own.clock.now()));
    return confirmTotpEnrolment(own, { actor, secret: SECRET, code });
  };

  test.each(['read committed', 'repeatable read'] as const)(
    'no rule, and the enrolment still inside its transaction (%s): the sign-in is asked for the code',
    async (isolation) => {
      const { actor } = await signIn(plainly(adapter));
      const open = await openTransaction(enrolling, (tx) => enrolIn(tx, actor), { isolation });
      expect(await signInBeside(open, plainly(adapter))).toBe('X_MFA_REQUIRED');
      expect(await live()).toHaveLength(1);
    },
  );

  // Signed in after the transaction began and before it wrote: at 'repeatable read' it cannot see that one, and
  // looks again once it has committed.
  test.each(['read committed', 'repeatable read'] as const)(
    'one signed in since the transaction (%s) began, before it enrols, ends with it',
    async (isolation) => {
      const { actor } = await signIn(plainly(adapter));
      const between = gate();
      let done: ConfirmedTotpEnrolment | null = null;
      const enrolled = withTransaction(
        async (tx) => {
          await tx.query({ text: 'select 1 from x_users', values: [] });
          await between.opened;
          done = await enrolIn(tx, actor);
        },
        { client: enrolling, isolation },
      );
      const { token } = await signIn(plainly(adapter));
      between.open();
      await enrolled;
      expect(await until(async () => (await live()).length === 1)).toBe(true);
      const { session } =
        (done as ConfirmedTotpEnrolment | null) ?? expect.unreachable('the code was the right one');
      expect(await live()).toEqual([session.id]);
      expect(await refusal(authenticate(plainly(adapter), token))).toBe('X_UNAUTHENTICATED');
    },
  );

  test.each(['read committed', 'repeatable read'] as const)(
    'no rule, and the sign-in inside a transaction of its own (%s): the enrolment waits, and ends it',
    async (isolation) => {
      const owner = plainly(postgresAuthAdapter(enrolling));
      const { actor } = await signIn(owner);
      const lifted: LoginResult[] = [];
      // Its look is over and its session is seen by nobody yet.
      const open = await openTransaction(
        signing,
        async (tx) => lifted.push(await signIn(plainly(postgresAuthAdapter(tx)))),
        { isolation },
      );
      const code = totpCode(SECRET, totpStep(owner.clock.now()));
      const enrolled = confirmTotpEnrolment(owner, { actor, secret: SECRET, code });
      expect(await untilBlocked(signing, 'enrol')).toBe(true);
      await open.end();
      const done = await enrolled;
      expect(await live()).toEqual([done?.session.id ?? 'the code was the right one']);
      expect(await refusal(authenticate(owner, lifted[0]?.token ?? ''))).toBe('X_UNAUTHENTICATED');
    },
  );

  describe('two enrolments at once, and nobody told "enrolled" whose phone is not the account’s', () => {
    const plain = (on: AuthAdapter) =>
      defineAuth({ adapter: on, password: { params: FAST_PARAMS } });
    /** Another step for the second: one window is spent once, and that is not what decides here. */
    const enrol = async (on: Auth, actor: LoginResult['actor'], steps: number) => {
      const { secret } = enrolTotp(on, { account: email });
      const code = totpCode(secret, totpStep(on.clock.now()) + steps);
      return { secret, done: await confirmTotpEnrolment(on, { actor, secret, code }) };
    };
    const stored = async () =>
      await openTotpSecret((await adapter.findUserById(id))?.mfaSecret ?? '');

    test('the second to write is refused, the first keeps its phone and its session', async () => {
      const racing = postgresAuthAdapter(enrolling);
      const { actor } = await signIn(plain(adapter));
      let first: Awaited<ReturnType<typeof enrol>> | null = null;
      beforeFactorWrite(racing, async () => {
        first = await enrol(plain(adapter), (await signIn(plain(adapter))).actor, 1);
      });
      expect(await refusal(enrol(plain(racing), actor, 0))).toBe('X_MFA_REQUIRED');
      const won = (first as Awaited<ReturnType<typeof enrol>> | null) ?? expect.unreachable('ran');
      expect(await stored()).toBe(won.secret);
      expect(await live()).toEqual([won.done?.session.id ?? 'the code was the right one']);
    });

    // [the owner's transaction, the other's, what the other hears]. A snapshot older than the owner's commit
    // cannot be written past, and says so itself: run again, it is asked for the code like the rest.
    test.each([
      ['read committed', undefined, 'X_MFA_REQUIRED'],
      ['repeatable read', undefined, 'X_MFA_REQUIRED'],
      ['read committed', 'read committed', 'X_MFA_REQUIRED'],
      ['repeatable read', 'read committed', 'X_MFA_REQUIRED'],
      ['read committed', 'repeatable read', 'X_DB_SERIALIZATION_FAILURE'],
      ['repeatable read', 'repeatable read', 'X_DB_SERIALIZATION_FAILURE'],
    ] as const)(
      'the owner inside a transaction still open (%s), the other in %s: refused as it commits',
      async (isolation, others, code) => {
        const { actor } = await signIn(plain(adapter));
        const other = await signIn(plain(adapter));
        let owner: Awaited<ReturnType<typeof enrol>> | null = null;
        const open = await openTransaction(
          enrolling,
          async (tx) => {
            owner = await enrol(plain(postgresAuthAdapter(tx)), actor, 0);
          },
          { isolation },
        );
        // The account has no authenticator yet, as anybody outside sees it, and that session is still good.
        const attempt = refusal(
          others === undefined
            ? enrol(plain(adapter), other.actor, 1)
            : withTransaction(
                async (tx) => await enrol(plain(postgresAuthAdapter(tx)), other.actor, 1),
                { client: signing, isolation: others },
              ),
        );
        expect(await untilBlocked(enrolling, 'sign-in')).toBe(true);
        await open.end();
        expect(await attempt).toBe(code);
        const won =
          (owner as Awaited<ReturnType<typeof enrol>> | null) ?? expect.unreachable('ran');
        expect(await stored()).toBe(won.secret);
        const kept = won.done ?? expect.unreachable('the code was the right one');
        expect(await live()).toEqual([kept.session.id]);
        expect((await authenticate(plain(adapter), kept.token)).roles).toEqual(['owner']);
      },
    );
  });

  describe('one write, whatever happens to it', () => {
    const plain = (on: AuthAdapter) =>
      defineAuth({ adapter: on, password: { params: FAST_PARAMS } });
    const enrol = (on: Auth, actor: LoginResult['actor']) =>
      confirmTotpEnrolment(on, {
        actor,
        secret: SECRET,
        code: totpCode(SECRET, totpStep(on.clock.now())),
      });
    /** `statement` in a transaction that holds its row until it is ended. */
    const holding = (statement: string, one: string) =>
      openTransaction(signing, (tx) => tx.query({ text: statement, values: [one] }));

    test('its connection killed half way: no authenticator, and every session as it was', async () => {
      const [mine, other] = [await signIn(plain(adapter)), await signIn(plain(adapter))];
      const own = plain(postgresAuthAdapter(enrolling));
      const held = await holding(
        'select id from x_sessions where id = $1 for update',
        other.session.id,
      );
      const attempt = refusal(enrol(own, mine.actor));
      // The account's row and this session's are taken; the other session's is the one it waits for.
      expect(await untilBlocked(signing, 'enrol')).toBe(true);
      await signing.query({
        text: `select pg_terminate_backend(pid) from pg_stat_activity
                where application_name = 'enrol' and wait_event_type = 'Lock'`,
        values: [],
      });
      expect(await attempt).toStartWith('X_DB_');
      await held.end();
      expect(await adapter.findUserById(id)).toMatchObject({
        mfaSecret: null,
        recoveryCodeHashes: [],
      });
      expect((await live()).sort()).toEqual([mine.session.id, other.session.id].sort());
    });

    test('an account changed while it waits keeps the change, and has the authenticator', async () => {
      const { actor } = await signIn(plain(adapter));
      const held = await holding(`update x_users set roles = '{admin}' where id = $1`, id);
      const attempt = enrol(plain(postgresAuthAdapter(enrolling)), actor);
      expect(await untilBlocked(signing, 'enrol')).toBe(true);
      await held.end();
      const done = (await attempt) ?? expect.unreachable('the code was the right one');
      expect(done.actor.roles).toEqual(['admin']);
      expect((await authenticate(plain(adapter), done.token)).roles).toEqual(['admin']);
      expect(await live()).toEqual([done.session.id]);
    });

    test('a session ended while it waits is no session to go on: nothing is written', async () => {
      const { actor } = await signIn(plain(adapter));
      const held = await openTransaction(signing, async (tx) => {
        await tx.query({ text: 'select id from x_users where id = $1 for update', values: [id] });
        await postgresAuthAdapter(tx).deleteSessionsForUser(id);
      });
      const attempt = refusal(enrol(plain(postgresAuthAdapter(enrolling)), actor));
      expect(await untilBlocked(signing, 'enrol')).toBe(true);
      await held.end();
      expect(await attempt).toBe('X_UNAUTHENTICATED');
      expect((await adapter.findUserById(id))?.mfaSecret).toBeNull();
      expect(await live()).toEqual([]);
    });
  });

  // The write alone and its COMMIT, with nobody left to look again: an enrolment whose process died there.
  describe('a process that dies as the enrolment commits leaves no session but the one that goes on', () => {
    const plain = (on: AuthAdapter) =>
      defineAuth({ adapter: on, password: { params: FAST_PARAMS } });
    const swap = async () => {
      const { session } = await signIn(plain(adapter));
      const to = newSession(auth.sessions, replacing(session, { mfaSatisfied: true })).session;
      const factor = { mfaSecret: 'x1.sealed', recoveryCodeHashes: ['code'] };
      const write = async (on: AuthAdapter) =>
        await on.replaceSecondFactor?.(id, null, factor, { from: session.id, to });
      return { to, write };
    };

    test('a sign-in while the write is not committed yet is asked for the code', async () => {
      const { to, write } = await swap();
      const open = await openTransaction(enrolling, (tx) => write(postgresAuthAdapter(tx)));
      const late = refusal(signIn(plain(adapter)));
      await Promise.race([late, untilBlocked(enrolling, 'sign-in')]);
      await open.end();
      expect(await late).toBe('X_MFA_REQUIRED');
      expect(await live()).toEqual([to.id]);
    });

    test('one whose session is not committed yet as the write begins ends with the others', async () => {
      const { to, write } = await swap();
      // Past its own look at the account, so nothing but the write can end it.
      const late = newSession(auth.sessions, { userId: id, mfaSatisfied: true });
      const open = await openTransaction(signing, (tx) =>
        postgresAuthAdapter(tx).createSession(late.session),
      );
      const written = write(postgresAuthAdapter(enrolling));
      await Promise.race([written, untilBlocked(signing, 'enrol')]);
      await open.end();
      expect(await written).toMatchObject({ mfaSecret: 'x1.sealed' });
      expect(await live()).toEqual([to.id]);
      expect(await refusal(authenticate(plain(adapter), late.token))).toBe('X_UNAUTHENTICATED');
    });
  });

  test('a sign-out everywhere in the same moment: one waits for the other, and neither is broken off', async () => {
    const plain = (on: AuthAdapter) =>
      defineAuth({ adapter: on, password: { params: FAST_PARAMS } });
    const [other, mine] = [await signIn(plain(adapter)), await signIn(plain(adapter))];
    const ends = (tx: DbTx, one: string) =>
      tx.query({ text: 'delete from x_sessions where id = $1', values: [one] });
    // Row by row, as one DELETE over the person's sessions takes them: the older first.
    const [taken, go] = [gate(), gate()];
    const sweep = withTransaction(
      async (tx) => {
        await ends(tx, other.session.id);
        taken.open();
        await go.opened;
        await ends(tx, mine.session.id);
      },
      { client: signing },
    );
    await taken.opened;
    const real = postgresAuthAdapter(enrolling);
    let asked = 0;
    const replaceSecondFactor: AuthAdapter['replaceSecondFactor'] = async (...change) => {
      asked += 1;
      return await real.replaceSecondFactor(...change);
    };
    const own = plain(adapterWith(real, { replaceSecondFactor }));
    const code = totpCode(SECRET, totpStep(own.clock.now()));
    const attempt = refusal(confirmTotpEnrolment(own, { actor: mine.actor, secret: SECRET, code }));
    expect(await untilBlocked(enrolling, 'enrol')).toBe(true);
    go.open();
    await sweep;
    // Its own session is among those that ended. And it was asked once: a deadlock would be asked again.
    expect(await attempt).toBe('X_UNAUTHENTICATED');
    expect(asked).toBe(1);
    expect((await adapter.findUserById(id))?.mfaSecret).toBeNull();
  });

  test('an enrolment that rolls back enrolled nobody and ends nobody', async () => {
    const { token } = await signIn();
    const open = await openTransaction(enrolling, (tx) =>
      saveTotpSecret(over(postgresAuthAdapter(tx)), id, SECRET),
    );
    await open.undo();
    expect((await authenticate(auth, token)).id).toBe(id);
    expect((await adapter.findUserById(id))?.mfaSecret).toBeNull();
  });
});
