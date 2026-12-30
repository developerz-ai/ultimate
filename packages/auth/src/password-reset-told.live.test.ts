// Whoever is told that a reset is done signs in with the new password, and stays signed in: on a server or
// another, whichever connection the list of old sessions was answered on, and however late. Two pools, one a
// server each. The other half, that every session of the old password ends, is `password-reset-race.live.test.ts`.
//
// Skips unless `TEST_DATABASE_URL` is set. It works in a database of its own, dropped at the end.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  type DbTx,
  dbUnavailable,
  type IsolationLevel,
  type PostgresClient,
  setDbClient,
  withTransaction,
} from '@ultimat3/db';
import type { AuthAdapter } from './adapter';
import { type Auth, authenticate, defineAuth, login } from './auth';
import { adapterWith, FAST_PARAMS } from './auth-fixture';
import { postgresAuthAdapter } from './builtin-adapter';
import {
  gate,
  LIVE_SETUP_MS,
  LIVE_URL,
  type LiveDatabase,
  liveDatabase,
  until,
} from './live-database-fixture';
import { hashPassword } from './password';
import { updatePrivileges } from './privileges';

const OLD = 'the-old-password-42';
const NEW = 'the-new-password-43';

const over = (adapter: AuthAdapter): Auth =>
  defineAuth({ adapter, password: { params: FAST_PARAMS } });

describe.skipIf(LIVE_URL === '')('live · a sign-in by whoever was told the reset is done', () => {
  let db: LiveDatabase;
  let resetting: PostgresClient;
  let adapter: AuthAdapter;
  let hashes: { readonly old: string; readonly new: string };
  let email: string;
  let id: string;

  beforeAll(async () => {
    db = await liveDatabase('reset_told');
    resetting = db.connect('reset');
    adapter = postgresAuthAdapter(db.connect('sign-in'));
    hashes = {
      old: await hashPassword(OLD, FAST_PARAMS),
      new: await hashPassword(NEW, FAST_PARAMS),
    };
  }, LIVE_SETUP_MS);
  afterAll(async () => {
    await db.drop();
  });
  beforeEach(async () => {
    id = crypto.randomUUID();
    email = `${id}@corp.test`;
    const row = {
      id,
      email,
      passwordHash: hashes.old,
      orgId: null,
      roles: [],
      createdAt: new Date(),
    };
    await adapter.createUser(row);
  });

  const reset = async (on: AuthAdapter) =>
    await updatePrivileges(over(on), id, { passwordHash: hashes.new });
  const signIn = (password: string) => login(over(adapter), { email, password });
  const live = async () => (await adapter.listSessions(id)).map((session) => session.id);

  interface Way {
    readonly isolation?: IsolationLevel;
    readonly nested?: boolean;
    /** The adapter an app declares once, on whatever `db()` is, instead of one on the transaction. */
    readonly ambient?: boolean;
    readonly firstFails?: boolean;
  }

  // Whichever connection the list of old sessions goes out on may be the one that answers late: on a
  // loaded server it ended whoever had signed in with the new password in the meantime.
  test.each<[string, Way]>([
    ['under read committed', {}],
    ['under repeatable read', { isolation: 'repeatable read' }],
    ['made in a savepoint', { nested: true }],
    ['on the adapter an app declares', { ambient: true }],
    ['whose first list was lost', { firstFails: true }],
  ])('%s: answered after a late list, so the new session is not on it', async (_, way) => {
    await signIn(OLD);
    const [arrived, go] = [gate(), gate()];
    let asked = 0;
    let told = false;
    const change = async (tx: DbTx) => {
      const own = postgresAuthAdapter(way.ambient === true ? undefined : tx);
      const listSessions = async (userId: string) => {
        asked += 1;
        if (way.firstFails === true && asked === 1) throw dbUnavailable('the connection was lost');
        arrived.open();
        await go.opened;
        return await own.listSessions(userId);
      };
      await reset(adapterWith(own, { listSessions }));
    };
    setDbClient(resetting);
    try {
      const changed = withTransaction(
        way.nested === true ? () => withTransaction(change) : change,
        { client: resetting, isolation: way.isolation },
      ).then(() => {
        told = true;
      });
      await arrived.opened;
      // Trips to the server, and long past any turn of the loop a finished transaction still owes.
      for (let trip = 0; trip < 3; trip += 1) await adapter.findUserById(id);
      expect(told).toBe(false);
      go.open();
      await changed;
    } finally {
      go.open();
      setDbClient(undefined);
    }
    // The one of the old password is on its way out, and the new one is not on the list.
    const { session, token } = await signIn(NEW);
    expect(await until(async () => (await live()).length === 1)).toBe(true);
    expect(await live()).toEqual([session.id]);
    expect((await authenticate(over(adapter), token)).id).toBe(id);
  });

  test('a pool of one connection: the list waits for no connection the change still holds', async () => {
    await signIn(OLD);
    const one = db.connect('one', { max: 1 });
    let listed = false;
    await withTransaction(
      async (tx) => {
        const own = postgresAuthAdapter(tx);
        const listSessions = async (userId: string) => {
          const found = await own.listSessions(userId);
          listed = true;
          return found;
        };
        await reset(adapterWith(own, { listSessions }));
      },
      { client: one },
    );
    expect(listed).toBe(true);
    expect(await until(async () => (await live()).length === 0)).toBe(true);
  });
});
