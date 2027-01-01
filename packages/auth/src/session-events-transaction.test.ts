// What a listener hears of sessions an app's own transaction ends or renews: nothing before the COMMIT, nothing
// of what was rolled back, and then everything in the order it was written. A push device taken off a session
// that went on, or moved to one that never was, is lost to its owner, who is told nothing.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { type DbClient, pgliteClient, raw, setDbClient, withTransaction } from '@ultimat3/db';
import type { AuthAdapter } from './adapter';
import { type Auth, defineAuth } from './auth';
import { postgresAuthAdapter } from './builtin-adapter';
import { refusal, rollBack, until } from './live-database-fixture';
import { enrolTotp, totpCode, totpStep } from './mfa';
import { saveTotpSecret } from './mfa-secret';
import { resolveActor } from './policy-bridge';
import { updatePrivileges } from './privileges';
import { disableUser } from './revocation';
import { createSession, rotateSession } from './session';
import { onSessionEvent, type SessionEvent } from './session-events';
import { AUTH_TABLES } from './tables';
import { confirmTotpEnrolment } from './totp-enrolment';

const PGLITE_BOOT_MS = 60_000;
const ADA = '00000000-0000-7000-8000-000000000e01';
const SECRET = 'JBSWY3DPEHPK3PXP';
const client = pgliteClient();
const other = pgliteClient();
const over = (adapter: AuthAdapter): Auth =>
  defineAuth({ adapter, mfa: { requiredFor: () => true } });

beforeAll(async () => {
  for (const entry of AUTH_TABLES) {
    for (const one of entry.split(';')) if (one.trim() !== '') await client.execute(raw(one));
  }
  await other.execute(raw('select 1'));
}, PGLITE_BOOT_MS);
afterAll(async () => {
  await client.close();
  await other.close();
});

let heard: SessionEvent[] = [];
let release = (): void => undefined;
beforeEach(async () => {
  setDbClient(client);
  await client.execute(raw('delete from x_users'));
  await postgresAuthAdapter(client).createUser({
    id: ADA,
    email: 'ada@example.com',
    passwordHash: 'old',
    orgId: null,
    roles: [],
    createdAt: new Date(),
  });
  heard = [];
  release = onSessionEvent((event) => void heard.push(event));
});
afterEach(() => {
  release();
  setDbClient(undefined);
});

const opened = async () =>
  (await createSession(over(postgresAuthAdapter(client)).sessions, { userId: ADA })).session;
const kinds = () => heard.map(({ kind }) => kind);

type Session = Awaited<ReturnType<typeof opened>>;
const WRITES: readonly (readonly [
  string,
  (auth: Auth, mine: Session) => Promise<unknown>,
  readonly SessionEvent['kind'][],
])[] = [
  [
    'a password change',
    (auth, mine) => updatePrivileges(auth, ADA, { passwordHash: 'new' }, mine),
    ['ended-for-user', 'rotated'],
  ],
  ['a role', (auth, mine) => updatePrivileges(auth, ADA, { roles: ['admin'] }, mine), ['rotated']],
  ['a rotation', (auth, mine) => rotateSession(auth.sessions, mine), ['rotated']],
  ['a disable', (auth) => disableUser(auth, ADA, 'reported'), ['ended-for-user']],
  [
    'the bare write of an authenticator',
    (auth) => saveTotpSecret(auth, ADA, SECRET),
    ['ended-for-user'],
  ],
  [
    'an enrolment',
    async (auth, session) => {
      const user = (await auth.adapter.findUserById(ADA)) ?? expect.unreachable('the owner');
      const { secret } = enrolTotp(auth, { account: 'ada@example.com' });
      const code = totpCode(secret, totpStep(auth.clock.now()));
      const actor = resolveActor({ kind: 'user', user, session });
      expect(await confirmTotpEnrolment(auth, { actor, secret, code })).not.toBeNull();
    },
    ['ended-for-user', 'rotated'],
  ],
];

describe.each<[string, (tx: DbClient) => AuthAdapter]>([
  ['built over the transaction', (tx) => postgresAuthAdapter(tx)],
  ['on the ambient client', () => postgresAuthAdapter()],
])('inside a transaction of the app’s, by an adapter %s', (_name, adapterFor) => {
  test.each(WRITES)('%s rolled back is told to nobody', async (_write, write) => {
    const mine = await opened();
    const undone = withTransaction(
      async (tx) => {
        await write(over(adapterFor(tx)), mine);
        throw rollBack();
      },
      { client },
    );
    expect(await refusal(undone)).toBe('X_AUTH_WRITE_FAILED');
    // real-clock: nothing may come, so there is nothing to wait for but a moment
    await Bun.sleep(20);
    expect(heard).toEqual([]);
    expect((await postgresAuthAdapter(client).getSession(mine.id))?.id).toBe(mine.id);
  });

  test.each(WRITES)(
    '%s is told once it is committed, in its order',
    async (_write, write, told) => {
      const mine = await opened();
      await withTransaction(
        async (tx) => {
          await write(over(adapterFor(tx)), mine);
          expect(heard).toEqual([]);
        },
        { client },
      );
      expect(await until(async () => heard.length >= told.length)).toBe(true);
      expect(kinds()).toEqual([...told]);
    },
  );
});

describe('told after the commit', () => {
  test('what a savepoint took back is left out, and the rest stands', async () => {
    const mine = await opened();
    await withTransaction(
      async () => {
        const auth = over(postgresAuthAdapter());
        const inner = withTransaction(async () => {
          await updatePrivileges(auth, ADA, { passwordHash: 'never' }, mine);
          throw rollBack();
        });
        expect(await refusal(inner)).toBe('X_AUTH_WRITE_FAILED');
        await updatePrivileges(auth, ADA, { roles: ['admin'] }, mine);
      },
      { client },
    );
    expect(await until(async () => heard.length > 0)).toBe(true);
    expect(kinds()).toEqual(['rotated']);
  });

  test('a listener that fails is told again, and what comes after waits for it', async () => {
    const mine = await opened();
    let failures = 1;
    const order: string[] = [];
    const done = onSessionEvent(({ kind }) => {
      if (kind === 'ended-for-user' && failures-- > 0) throw rollBack();
      order.push(kind);
    });
    try {
      await withTransaction(
        () => updatePrivileges(over(postgresAuthAdapter()), ADA, { passwordHash: 'new' }, mine),
        { client },
      );
      expect(await until(async () => order.length >= 2)).toBe(true);
      // The other way round a push device would be moved to the new id, and then taken off for not having the old.
      expect(order).toEqual(['ended-for-user', 'rotated']);
    } finally {
      done();
    }
  });

  test('an adapter of another database is told of at once: that transaction takes nothing back', async () => {
    const mine = await opened();
    const undone = withTransaction(
      async () => {
        const auth = over(postgresAuthAdapter(client));
        await updatePrivileges(auth, ADA, { passwordHash: 'new' }, mine);
        expect(kinds()).toEqual(['ended-for-user', 'rotated']);
        throw rollBack();
      },
      { client: other },
    );
    expect(await refusal(undone)).toBe('X_AUTH_WRITE_FAILED');
  });
});
