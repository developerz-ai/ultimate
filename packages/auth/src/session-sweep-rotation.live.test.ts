// "Sign out everywhere" beside a session an open transaction is rotating, on a real server and two
// connections. One DELETE sees one snapshot: it waits for the old row, finds it gone when the
// transaction commits, and the replacement was not there when it began.
//
// Skips unless `TEST_DATABASE_URL` is set. It works in a database of its own, dropped at the end.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { type PostgresClient, withTransaction } from '@ultimat3/db';
import type { AuthAdapter } from './adapter';
import { type Auth, authenticate, defineAuth } from './auth';
import { postgresAuthAdapter } from './builtin-adapter';
import {
  gate,
  LIVE_SETUP_MS,
  LIVE_URL,
  type LiveDatabase,
  liveDatabase,
  rollBack,
  untilBlocked,
} from './live-database-fixture';
import { updatePrivileges } from './privileges';
import { revokeOrgSessions, revokeSessionsCreatedBefore, revokeUserSessions } from './revocation';
import { createSession, type IssuedSession, revokeOtherSessions } from './session';

const REASON = 'stolen laptop';

describe.skipIf(LIVE_URL === '')('live · a sweep beside a rotation in an open transaction', () => {
  let db: LiveDatabase;
  let sweeping: PostgresClient;
  let rotating: PostgresClient;
  let adapter: AuthAdapter;
  let auth: Auth;
  let id: string;
  let org: string;
  let stolen: IssuedSession;

  beforeAll(async () => {
    db = await liveDatabase('sweep_rotation');
    sweeping = db.connect('sweep');
    rotating = db.connect('rotate');
    adapter = postgresAuthAdapter(sweeping);
    auth = defineAuth({ adapter });
  }, LIVE_SETUP_MS);
  afterAll(async () => {
    await db.drop();
  });
  afterEach(async () => {
    await adapter.deleteSessionsForUser(id);
  });
  beforeEach(async () => {
    [id, org] = [crypto.randomUUID(), crypto.randomUUID()];
    await adapter.createUser({
      id,
      email: `${id}@corp.test`,
      passwordHash: null,
      orgId: org,
      roles: [],
      createdAt: new Date(),
    });
    stolen = await createSession(auth.sessions, { userId: id, mfaSatisfied: true });
  });

  /** `sweep` begun while a transaction holds the rotation of `stolen`; what it answered, and the token. */
  const beside = async (sweep: () => Promise<number>) => {
    const done = gate();
    const rotated = gate();
    let token = '';
    const open = withTransaction(
      async (tx) => {
        const own = defineAuth({ adapter: postgresAuthAdapter(tx) });
        const { session } = await updatePrivileges(own, id, { roles: ['editor'] }, stolen.session);
        token = session?.token ?? '';
        rotated.open();
        await done.opened;
      },
      { client: rotating },
    );
    await rotated.opened;
    const swept = sweep();
    expect(await untilBlocked(rotating, 'sweep')).toBe(true);
    done.open();
    await open;
    return { ended: await swept, token };
  };
  const opens = async (token: string): Promise<boolean> =>
    await authenticate(auth, token).then(
      () => true,
      () => false,
    );

  test('revokeUserSessions ends the replacement and counts it', async () => {
    const { ended, token } = await beside(() => revokeUserSessions(auth, id, REASON));
    expect(token).not.toBe('');
    expect(await opens(token)).toBe(false);
    expect(ended).toBe(1);
  });

  test('revokeOtherSessions ends it and keeps the session that asked', async () => {
    const mine = await createSession(auth.sessions, { userId: id, mfaSatisfied: true });
    const { ended, token } = await beside(() =>
      revokeOtherSessions(auth.sessions, id, mine.session.id),
    );
    expect(await opens(token)).toBe(false);
    expect(await opens(mine.token)).toBe(true);
    expect(ended).toBe(1);
  });

  test('revokeOrgSessions ends it', async () => {
    const { ended, token } = await beside(() => revokeOrgSessions(auth, org, REASON));
    expect(await opens(token)).toBe(false);
    expect(ended).toBe(1);
  });

  test('revokeSessionsCreatedBefore ends it: a rotation keeps the instant it was born', async () => {
    const after = new Date(Date.now() + 60_000);
    const { ended, token } = await beside(() => revokeSessionsCreatedBefore(auth, after, REASON));
    expect(await opens(token)).toBe(false);
    expect(ended).toBe(1);
  });

  test('a rotation that rolls back leaves the session it had, and the sweep ends that one', async () => {
    const done = gate();
    const rotated = gate();
    const open = withTransaction(
      async (tx) => {
        const own = defineAuth({ adapter: postgresAuthAdapter(tx) });
        await updatePrivileges(own, id, { roles: ['editor'] }, stolen.session);
        rotated.open();
        await done.opened;
        throw rollBack();
      },
      { client: rotating },
    ).catch(() => undefined);
    await rotated.opened;
    const swept = revokeUserSessions(auth, id, REASON);
    expect(await untilBlocked(rotating, 'sweep')).toBe(true);
    done.open();
    await open;
    expect(await swept).toBe(1);
    expect(await opens(stolen.token)).toBe(false);
  });
});
