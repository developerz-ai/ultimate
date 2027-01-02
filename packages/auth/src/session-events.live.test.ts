// What a listener with a table of its own is left with, on a real server: one row, a push device, that hangs on a
// session. The session is renewed or ended by transactions that overlap the listener's own statement, by one that
// is rolled back, and by two requests of one form at once.
//
// Skips unless `TEST_DATABASE_URL` is set. It works in a database of its own, dropped at the end.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { type PostgresClient, raw, sql, withTransaction } from '@ultimat3/db';
import type { AuthAdapter } from './adapter';
import { type Auth, defineAuth } from './auth';
import { adapterWith } from './auth-fixture';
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
import { enrolTotp, totpCode, totpStep } from './mfa';
import { resolveActor } from './policy-bridge';
import { createSession, rotateSession } from './session';
import { onSessionEvent, type SessionEvent } from './session-events';
import { confirmTotpEnrolment } from './totp-enrolment';

describe.skipIf(LIVE_URL === '')('live · what hangs off a session, in a table of its own', () => {
  let db: LiveDatabase;
  let app: PostgresClient;
  let devices: PostgresClient;
  let watcher: PostgresClient;
  let id: string;
  let release = (): void => undefined;
  /** How long the listener is busy once it has moved one. */
  let afterMoveMs = 0;

  const over = (adapter: AuthAdapter): Auth => defineAuth({ adapter });
  const sessionOf = async () =>
    (await createSession(over(postgresAuthAdapter(app)).sessions, { userId: id })).session;
  const standing = async () =>
    (await postgresAuthAdapter(app).listSessions(id)).map((session) => session.id);
  const hangsOn = async () =>
    (await devices.query<{ readonly on: string }>(sql`select session_id as on from devices`)).map(
      (row) => row.on,
    );

  /** As the push listener: a statement an event, on a client of its own. */
  const listen = async (event: SessionEvent): Promise<void> => {
    if (event.kind === 'rotated') {
      const { from, to } = event;
      const moved = await devices.execute(
        sql`update devices set session_id = ${to} where session_id = ${from}`,
      );
      // real-clock: the other request goes on meanwhile
      if (moved > 0) await Bun.sleep(afterMoveMs);
    } else if (event.kind === 'ended') {
      await devices.execute(sql`delete from devices where session_id = ${event.sessionId}`);
    } else if (event.kind === 'ended-for-user') {
      await devices.execute(
        sql`delete from devices where session_id is distinct from ${event.keepSessionId}::text`,
      );
    }
  };

  beforeAll(async () => {
    db = await liveDatabase('events');
    app = db.connect('app');
    devices = db.connect('devices');
    watcher = db.connect('watcher');
    await app.execute(raw('create table devices (endpoint text primary key, session_id text)'));
  }, LIVE_SETUP_MS);
  afterAll(async () => {
    await db.drop();
  });
  beforeEach(async () => {
    await app.execute(raw('delete from devices'));
    id = crypto.randomUUID();
    await postgresAuthAdapter(app).createUser({
      id,
      email: `${id}@corp.test`,
      passwordHash: null,
      orgId: null,
      roles: [],
      createdAt: new Date(),
    });
    afterMoveMs = 0;
    release = onSessionEvent(listen);
  });
  afterEach(() => release());

  const phoneOn = (sessionId: string) =>
    app.execute(sql`insert into devices values ('phone', ${sessionId})`);
  const renewedIn = (session: Awaited<ReturnType<typeof sessionOf>>) =>
    withTransaction(
      async (tx) => await rotateSession(over(postgresAuthAdapter(tx)).sessions, session),
      { client: app },
    );

  test('renewed twice, by two transactions, while the first move still waits: it is on the last', async () => {
    const mine = await sessionOf();
    await phoneOn(mine.id);
    // Whatever holds the device's row, the move of the first renewal waits for it.
    const holder = await openTransaction(watcher, (tx) =>
      tx.execute(raw('select 1 from devices for update')),
    );
    const first = await renewedIn(mine);
    expect(await untilBlocked(app, 'devices')).toBe(true);
    const second = await renewedIn(first.session);
    // real-clock: as long as the second move would need to pass the first, which finds nothing to move yet
    await Bun.sleep(50);
    await holder.end();
    const last = second.session.id;
    expect(await until(async () => (await hangsOn())[0] === last)).toBe(true);
    expect(await standing()).toEqual([last]);
  });

  test('an enrolment rolled back, by an adapter that watches `createSession`: it is where it was', async () => {
    const mine = await sessionOf();
    await phoneOn(mine.id);
    const undone = withTransaction(
      async (tx) => {
        const ours = postgresAuthAdapter(tx);
        const auth = over(adapterWith(ours, { createSession: ours.createSession.bind(ours) }));
        const user = (await ours.findUserById(id)) ?? expect.unreachable('the owner');
        const { secret } = enrolTotp(auth, { account: user.email });
        const code = totpCode(secret, totpStep(auth.clock.now()));
        const actor = resolveActor({ kind: 'user', user, session: mine });
        expect(await confirmTotpEnrolment(auth, { actor, secret, code })).not.toBeNull();
        throw rollBack();
      },
      { client: app },
    );
    expect(await refusal(undone)).toBe('X_AUTH_WRITE_FAILED');
    // real-clock: nothing may come, so there is nothing to wait for but a moment
    await Bun.sleep(50);
    expect(await standing()).toEqual([mine.id]);
    expect(await hangsOn()).toEqual([mine.id]);
  });

  test('one form posted twice at once: one renewal stands, and it is on that one', async () => {
    // The other one is done meanwhile, so whoever moves the device before it has won ends without it.
    afterMoveMs = 50;
    for (let round = 0; round < 3; round += 1) {
      const mine = await sessionOf();
      await phoneOn(mine.id);
      const { sessions } = over(postgresAuthAdapter(app));
      const both = await Promise.allSettled([
        rotateSession(sessions, mine),
        rotateSession(sessions, mine),
      ]);
      expect(both.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
      const left = await standing();
      expect(left).toHaveLength(1);
      expect(await hangsOn()).toEqual(left);
      await app.execute(sql`delete from x_sessions where user_id = ${id}`);
      await app.execute(raw('delete from devices'));
    }
  });
});
