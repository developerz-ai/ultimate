// A sign-in in flight while the password is reset or the account disabled, on a real server and two
// connections: with either of them inside a transaction still open, at both isolation levels. Nobody
// waits for anybody, no session is left on the old password once both have committed, and none is taken
// from somebody whose password is right.
//
// Skips unless `TEST_DATABASE_URL` is set. It works in a database of its own, dropped at the end.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { type PostgresClient, setDbClient, withTransaction } from '@ultimat3/db';
import type { AuthAdapter } from './adapter';
import { type Auth, authenticate, defineAuth, type LoginResult, login, logout } from './auth';
import { FAST_PARAMS } from './auth-fixture';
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
  rollBack,
  until,
} from './live-database-fixture';
import { recoveryCodeHash, totpCode, totpStep } from './mfa';
import { completeMfa } from './mfa-challenge';
import { mfaChallengeOf } from './mfa-handoff';
import { saveTotpSecret } from './mfa-secret';
import { hashPassword, needsRehash } from './password';
import { updatePrivileges } from './privileges';
import { disableUser, enableUser } from './revocation';
import { rotateSession } from './session';

const OLD = 'the-old-password-42';
const NEW = 'the-new-password-43';
const SECRET = 'JBSWY3DPEHPK3PXP';
/** Below `FAST_PARAMS`, so a sign-in on it writes a stronger hash. */
const WEAK = { algorithm: 'argon2id', memoryCost: 4096, timeCost: 1 } as const;

const over = (adapter: AuthAdapter): Auth =>
  defineAuth({ adapter, password: { params: FAST_PARAMS }, rateLimit: { maxAttempts: 100 } });

describe.skipIf(LIVE_URL === '')('live · a sign-in in flight during a password reset', () => {
  let db: LiveDatabase;
  let signingIn: PostgresClient;
  let resetting: PostgresClient;
  let adapter: AuthAdapter;
  let auth: Auth;
  let newHash: string;
  let email: string;
  let id: string;

  beforeAll(async () => {
    db = await liveDatabase('reset_race');
    signingIn = db.connect('sign-in');
    resetting = db.connect('reset');
    adapter = postgresAuthAdapter(signingIn);
    auth = over(adapter);
    newHash = await hashPassword(NEW, FAST_PARAMS);
  }, LIVE_SETUP_MS);
  afterAll(async () => {
    await db.drop();
  });

  const person = async (passwordHash: string | null): Promise<void> => {
    id = crypto.randomUUID();
    email = `${id}@corp.test`;
    const row = { id, email, passwordHash, orgId: null, roles: [], createdAt: new Date() };
    await adapter.createUser(row);
  };
  beforeEach(async () => {
    await person(await hashPassword(OLD, FAST_PARAMS));
  });

  const reset = async (on: AuthAdapter = postgresAuthAdapter(resetting)) =>
    await updatePrivileges(over(on), id, { passwordHash: newHash });
  const signIn = (password: string, on: Auth = auth): Promise<LoginResult> =>
    login(on, { email, password });
  const opens = async (token: string): Promise<boolean> =>
    (await refusal(authenticate(auth, token))) === null;
  const nobodyIn = () => until(async () => (await adapter.listSessions(id)).length === 0);
  const onlyTheNewPasswordOpens = async (): Promise<void> => {
    expect(await nobodyIn()).toBe(true);
    expect(await refusal(signIn(OLD))).toBe('X_UNAUTHENTICATED');
    expect(await refusal(signIn(NEW))).toBeNull();
  };

  test('a reset that landed before the session was written refuses it', async () => {
    const held = heldBefore(adapter, 'createSession');
    const attempt = refusal(signIn(OLD, over(held.adapter)));
    await held.arrived;
    await reset();
    held.release();
    expect(await attempt).toBe('X_UNAUTHENTICATED');
    await onlyTheNewPasswordOpens();
  });

  test('a reset still inside its transaction holds nobody up, and ends the session as it commits', async () => {
    const open = await openTransaction(resetting, (tx) => reset(postgresAuthAdapter(tx)));
    const { token } = await signIn(OLD);
    // Not reset yet: the old password is still the password.
    expect(await opens(token)).toBe(true);
    await open.end();
    await onlyTheNewPasswordOpens();
    expect(await opens(token)).toBe(false);
  });

  test('so does one whose transaction reads an older snapshot than the session', async () => {
    const [snapshot, entered] = [gate(), gate()];
    const opening = openTransaction(
      resetting,
      async (tx) => {
        const own = postgresAuthAdapter(tx);
        // The snapshot is taken here, and no sweep inside this transaction sees what follows.
        await own.findUserById(id);
        snapshot.open();
        await entered.opened;
        expect((await reset(own)).sessionsRevoked).toBe(0);
      },
      { isolation: 'repeatable read' },
    );
    await snapshot.opened;
    // From outside: a sign-in called in the body is that transaction's own, and looks again itself.
    await signIn(OLD);
    entered.open();
    const open = await opening;
    expect(await adapter.listSessions(id)).toHaveLength(1);
    await open.end();
    await onlyTheNewPasswordOpens();
  });

  test('a reset that rolls back, whole or by a savepoint, ends nobody', async () => {
    const open = await openTransaction(resetting, (tx) => reset(postgresAuthAdapter(tx)));
    const { token } = await signIn(OLD);
    await open.undo();
    const outer = await openTransaction(resetting, async () => {
      await withTransaction(async (tx) => {
        await reset(postgresAuthAdapter(tx));
        throw rollBack();
      }).catch(() => undefined);
    });
    await outer.end();
    // Longer than a sweep takes, which the tests around this one wait for.
    // real-clock: another process's time, the server's
    await Bun.sleep(100);
    expect(await opens(token)).toBe(true);
  });

  test.each(['read committed', 'repeatable read'] as const)(
    'a sign-in inside an open transaction, %s, is ended after it commits over a reset',
    async (isolation) => {
      let token = '';
      const open = await openTransaction(
        signingIn,
        async (tx) => {
          token = (await signIn(OLD, over(postgresAuthAdapter(tx)))).token;
        },
        { isolation },
      );
      // The reset waits for nothing, and cannot see the session.
      expect((await reset()).sessionsRevoked).toBe(0);
      await open.end();
      await onlyTheNewPasswordOpens();
      expect(await opens(token)).toBe(false);
    },
  );

  test.each([
    ['updatePrivileges', 'reset'],
    ['updatePrivileges', 'disable'],
    ['rotateSession', 'reset'],
    ['rotateSession', 'disable'],
  ])('given a new id by %s after a %s landed, it is refused', async (by, landed) => {
    const [entered, go] = [gate(), gate()];
    const signing = withTransaction(
      async (tx) => {
        const own = over(postgresAuthAdapter(tx));
        const { session } = await signIn(OLD, own);
        entered.open();
        await go.opened;
        if (by === 'rotateSession') return (await rotateSession(own.sessions, session)).token;
        const raised = await updatePrivileges(own, id, { roles: ['member'] }, session);
        return raised.session?.token ?? '';
      },
      { client: signingIn },
    );
    await entered.opened;
    // From outside: called in the body it would be that transaction's own change.
    if (landed === 'reset') await reset();
    else await disableUser(over(postgresAuthAdapter(resetting)), id, 'incident');
    go.open();
    // Over already as the other committed, so there is nothing to renew.
    expect(await refusal(signing)).toBe('X_UNAUTHENTICATED');
    if (landed === 'disable') await enableUser(auth, id);
    expect(await adapter.listSessions(id)).toEqual([]);
  });

  test('both inside open transactions: whichever commits last ends the session', async () => {
    for (const last of ['reset', 'sign-in']) {
      await person(await hashPassword(OLD, FAST_PARAMS));
      const entering = await openTransaction(signingIn, (tx) =>
        signIn(OLD, over(postgresAuthAdapter(tx))),
      );
      const leaving = await openTransaction(resetting, (tx) => reset(postgresAuthAdapter(tx)));
      const order = last === 'reset' ? [entering, leaving] : [leaving, entering];
      for (const each of order) await each.end();
      await onlyTheNewPasswordOpens();
    }
  });

  test('a write nobody awaited is still refused once its transaction is over, never sent on its own', async () => {
    const ended = gate();
    let late: Promise<string | null> = Promise.resolve(null);
    await withTransaction(
      async (tx) => {
        const own = postgresAuthAdapter(tx);
        late = ended.opened.then(() => refusal(own.updateUser(id, { roles: ['late'] })));
        await reset(own);
      },
      { client: resetting },
    );
    // While the look after the commit runs, and after it.
    ended.open();
    expect(await late).toBe('X_DB_TRANSACTION_CLOSED');
    expect((await adapter.findUserById(id))?.roles).toEqual([]);
  });

  test('a request that swaps its session in one transaction, a reset in another: neither fails', async () => {
    const first = await signIn(OLD);
    const swap = await openTransaction(signingIn, async (tx) => {
      const own = over(postgresAuthAdapter(tx));
      await logout(own, first.token);
      await signIn(OLD, own);
    });
    // It waits for the session the other one deleted, and holds the person's row meanwhile.
    const done = withTransaction((tx) => reset(postgresAuthAdapter(tx)), { client: resetting });
    await swap.end();
    await done;
    await onlyTheNewPasswordOpens();
  });

  describe('a sign-in with the new password beside the reset stands', () => {
    const stands = async (token: string): Promise<void> => {
      // real-clock: another process's time, the server's: longer than the sweep it must not meet
      await Bun.sleep(100);
      expect(await opens(token)).toBe(true);
      expect(await adapter.listSessions(id)).toHaveLength(1);
    };

    test('in the same transaction, also when the reset is in a savepoint', async () => {
      for (const nested of [false, true]) {
        await person(await hashPassword(OLD, FAST_PARAMS));
        await signIn(OLD);
        const { token } = await withTransaction(
          async (tx) => {
            const own = postgresAuthAdapter(tx);
            await signIn(OLD, over(own));
            if (nested) await withTransaction((inner) => reset(postgresAuthAdapter(inner)));
            else await reset(own);
            return await signIn(NEW, over(own));
          },
          { client: resetting },
        );
        await stands(token);
      }
    });

    test('in the same transaction, signed in with the old one and changed there, new id or not', async () => {
      for (const rotateOnPrivilegeChange of [true, false]) {
        await person(await hashPassword(OLD, FAST_PARAMS));
        const token = await withTransaction(
          async (tx) => {
            const own = defineAuth({
              adapter: postgresAuthAdapter(tx),
              password: { params: FAST_PARAMS },
              session: { rotateOnPrivilegeChange },
            });
            const mine = await signIn(OLD, own);
            const patch = { passwordHash: newHash };
            return ((await updatePrivileges(own, id, patch, mine.session)).session ?? mine).token;
          },
          { client: resetting },
        );
        await stands(token);
      }
    });

    test('straight after it, and with the ambient adapter an app declares', async () => {
      setDbClient(resetting);
      try {
        const own = over(postgresAuthAdapter());
        await signIn(OLD);
        await withTransaction(() => reset(postgresAuthAdapter()));
        const { token } = await signIn(NEW, own);
        await stands(token);
      } finally {
        setDbClient(undefined);
      }
    });

    test('and so does the session that changed the password, rotated or kept as it is', async () => {
      for (const rotateOnPrivilegeChange of [true, false]) {
        await person(await hashPassword(OLD, FAST_PARAMS));
        const mine = await signIn(OLD);
        await signIn(OLD);
        const { session } = await withTransaction(
          async (tx) =>
            await updatePrivileges(
              defineAuth({
                adapter: postgresAuthAdapter(tx),
                session: { rotateOnPrivilegeChange },
              }),
              id,
              { passwordHash: newHash },
              mine.session,
            ),
          { client: resetting },
        );
        expect(session === undefined).toBe(!rotateOnPrivilegeChange);
        await stands((session ?? mine).token);
      }
    });
  });

  test('the stronger hash of a sign-in in flight never lands over the new password', async () => {
    await person(await hashPassword(OLD, WEAK));
    const held = heldBefore(adapter, 'replacePasswordHash');
    const attempt = refusal(signIn(OLD, over(held.adapter)));
    await held.arrived;
    await reset();
    held.release();
    expect(await attempt).toBe('X_UNAUTHENTICATED');
    expect((await adapter.findUserById(id))?.passwordHash).toBe(newHash);
    await onlyTheNewPasswordOpens();
  });

  test('a reset to the same password refuses no sign-in, and ends the sessions stored before it', async () => {
    const same = await hashPassword(OLD, FAST_PARAMS);
    const again = () =>
      updatePrivileges(over(postgresAuthAdapter(resetting)), id, { passwordHash: same });
    const held = heldBefore(adapter, 'createSession');
    const attempt = signIn(OLD, over(held.adapter));
    await held.arrived;
    await again();
    held.release();
    const { token } = await attempt;
    expect(await opens(token)).toBe(true);
    // One stored in a transaction still open is one of those: the reset is all it can tell them apart by.
    let inside = '';
    const open = await openTransaction(signingIn, async (tx) => {
      inside = (await signIn(OLD, over(postgresAuthAdapter(tx)))).token;
    });
    await updatePrivileges(over(postgresAuthAdapter(resetting)), id, {
      passwordHash: await hashPassword(OLD, FAST_PARAMS),
    });
    await open.end();
    expect(await opens(inside)).toBe(false);
    expect(await refusal(signIn(OLD))).toBeNull();
  });

  test('forty correct sign-ins at once all open, on a hash each of them would replace', async () => {
    await person(await hashPassword(OLD, WEAK));
    const all = await Promise.all(Array.from({ length: 40 }, () => refusal(signIn(OLD))));
    expect(all).toEqual(Array.from({ length: 40 }, () => null));
    expect(await adapter.listSessions(id)).toHaveLength(40);
    const stored = (await adapter.findUserById(id))?.passwordHash ?? '';
    expect(needsRehash(stored, FAST_PARAMS)).toBe(false);
  });

  test('a disable is the same: before the session, beside it, and around it', async () => {
    const operator = over(postgresAuthAdapter(resetting));
    const held = heldBefore(adapter, 'createSession');
    const attempt = refusal(signIn(OLD, over(held.adapter)));
    await held.arrived;
    await disableUser(operator, id, 'incident');
    held.release();
    expect(await attempt).toBe('X_UNAUTHENTICATED');

    for (const inside of ['disable', 'sign-in']) {
      await enableUser(operator, id);
      const disable = (on: AuthAdapter) => disableUser(over(on), id, 'incident');
      const enter = (on: AuthAdapter) => signIn(OLD, over(on));
      const open =
        inside === 'disable'
          ? await openTransaction(resetting, (tx) => disable(postgresAuthAdapter(tx)))
          : await openTransaction(signingIn, (tx) => enter(postgresAuthAdapter(tx)));
      if (inside === 'disable') await enter(adapter);
      else await disable(postgresAuthAdapter(resetting));
      await open.end();
      expect(await nobodyIn()).toBe(true);
    }
    await enableUser(operator, id);
    expect(await adapter.listSessions(id)).toEqual([]);
  });

  describe('with a second factor', () => {
    const codes = Array.from({ length: 40 }, (_, at) => `code-${at}`);
    const enrol = async (): Promise<void> => {
      await saveTotpSecret(auth, id, SECRET);
      await adapter.updateUser(id, { recoveryCodeHashes: codes.map(recoveryCodeHash) });
    };
    const challenge = async (password: string): Promise<string> =>
      mfaChallengeOf(await signIn(password).catch((error: unknown) => error)) ?? '';
    const now = (): string => totpCode(SECRET, totpStep(new Date()));

    test('a challenge opened before the reset does not finish after it; a new one does', async () => {
      await enrol();
      const before = await challenge(OLD);
      expect(before).not.toBe('');
      await reset();
      expect(await refusal(completeMfa(auth, before, now()))).toBe('X_UNAUTHENTICATED');
      expect(await adapter.listSessions(id)).toEqual([]);
      expect(await refusal(completeMfa(auth, await challenge(NEW), now()))).toBeNull();
    });

    test('a second leg in flight over the reset is refused, or ended by it', async () => {
      await enrol();
      const before = await challenge(OLD);
      const held = heldBefore(adapter, 'createSession');
      const attempt = refusal(completeMfa(over(held.adapter), before, codes[0] ?? ''));
      await held.arrived;
      await reset();
      held.release();
      expect(await attempt).toBe('X_UNAUTHENTICATED');
      expect(await adapter.listSessions(id)).toEqual([]);

      const again = await challenge(NEW);
      const next = await hashPassword('a-third-password-44', FAST_PARAMS);
      const open = await openTransaction(resetting, (tx) =>
        updatePrivileges(over(postgresAuthAdapter(tx)), id, { passwordHash: next }),
      );
      // By the authenticator: a recovery code is a write on the row the reset holds.
      expect(await refusal(completeMfa(auth, again, now()))).toBeNull();
      await open.end();
      expect(await nobodyIn()).toBe(true);
    });

    test('a first leg whose transaction rolls back, the stronger hash with it, finishes all the same', async () => {
      await person(await hashPassword(OLD, WEAK));
      await enrol();
      const before = (await adapter.findUserById(id))?.passwordHash;
      // `X_MFA_REQUIRED` is a throw, and the transaction ends with it.
      const thrown = await withTransaction((tx) => signIn(OLD, over(postgresAuthAdapter(tx))), {
        client: signingIn,
      }).catch((error: unknown) => error);
      expect((await adapter.findUserById(id))?.passwordHash).toBe(before ?? '');
      const sealed = mfaChallengeOf(thrown) ?? '';
      expect(await refusal(completeMfa(auth, sealed, now()))).toBeNull();
      // And a reset ends that challenge like every other.
      await reset();
      expect(await refusal(completeMfa(auth, sealed, codes[0] ?? ''))).toBe('X_UNAUTHENTICATED');
    });

    test('a second leg inside an open transaction is ended after it commits over the reset', async () => {
      await enrol();
      const before = await challenge(OLD);
      const open = await openTransaction(signingIn, (tx) =>
        completeMfa(over(postgresAuthAdapter(tx)), before, now()),
      );
      await reset();
      await open.end();
      expect(await nobodyIn()).toBe(true);
    });

    test('forty first legs at once on an old hash open forty challenges that all finish', async () => {
      await person(await hashPassword(OLD, WEAK));
      await enrol();
      const challenges = await Promise.all(codes.map(() => challenge(OLD)));
      const all = await Promise.all(
        challenges.map((sealed, at) => refusal(completeMfa(auth, sealed, codes[at] ?? ''))),
      );
      expect(all).toEqual(codes.map(() => null));
    });
  });
});
