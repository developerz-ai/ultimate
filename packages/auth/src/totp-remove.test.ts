// Taking an authenticator off: `removeTotpEnrolment`. As much is asked as for a replacement, a code of the one
// in use, and the session that showed it goes on: clearing the secret by hand ends that one with the others.

import { describe, expect, spyOn, test } from 'bun:test';
import { logger } from '@ultimat3/core';
import type { AuthAdapter } from './adapter';
import { authenticate } from './auth';
import { adapterWith, caught } from './auth-fixture';
import { AuthError } from './errors';
import { totpStep } from './mfa';
import { owesMfaEnrolment } from './mfa-enrolment';
import { AWAY, beforeFactorWrite, factorWorld, HOME } from './second-factor-fixture';
import { onSessionEvent, type SessionEvent } from './session-events';
import { removeTotpEnrolment } from './totp-enrolment';

const unwrap = <T>(value: T | null): T => value ?? expect.unreachable('there was one to change');

/** An owner whose authenticator is set, signed in, with its recovery codes at hand. */
async function enrolledWorld(...rule: Parameters<typeof factorWorld>) {
  const world = await factorWorld(...rule);
  const mine = world.phone();
  const first = await world.enter(HOME);
  const here = unwrap(await world.confirm(first.actor, mine));
  // The window of the first code is over: the next one is another.
  world.clock.advance(60_000);
  const stored = async () => unwrap(await world.adapter.findUserById(world.id));
  const remove = (currentCode: string, actor = here.actor) =>
    removeTotpEnrolment(world.auth, { actor, currentCode, ip: HOME });
  return { ...world, mine, here, stored, remove };
}

type FactorWrite = Parameters<Required<AuthAdapter>['replaceSecondFactor']>;

/** `adapter`, each of whose writes of a factor is `during`'s to change something before. */
const writing = (
  adapter: AuthAdapter,
  during: (...change: FactorWrite) => Promise<FactorWrite>,
): AuthAdapter =>
  adapterWith(adapter, {
    replaceSecondFactor: async (...change: FactorWrite) =>
      await unwrap(adapter.replaceSecondFactor ?? null).apply(adapter, await during(...change)),
  });

describe('removeTotpEnrolment', () => {
  test('takes the authenticator and its codes, and this session goes on under a new id', async () => {
    const { auth, adapter, id, enter, mine, here, stored, remove } = await enrolledWorld();
    const done = unwrap(await remove(mine.code()));
    expect(await stored()).toMatchObject({ mfaSecret: null, recoveryCodeHashes: [] });
    expect(done.cookie).toContain(done.token);
    expect(done.actor.roles).toEqual(['owner']);
    expect((await authenticate(auth, done.token)).roles).toEqual(['owner']);
    expect((await caught(() => authenticate(auth, here.token)))?.code).toBe('X_UNAUTHENTICATED');
    expect((await adapter.listSessions(id)).map((session) => session.id)).toEqual([
      done.session.id,
    ]);
    // Its end is the one it had: taking a factor off buys no time.
    expect(done.session.absoluteExpiresAt).toEqual(here.session.absoluteExpiresAt);
    expect((await enter(AWAY)).actor.roles).toEqual(['owner']);
  });

  test('every other session of the account is over, and that is said before this one is renamed', async () => {
    const { auth, adapter, clock, id, mine, here, remove } = await enrolledWorld();
    const other = { ...here.session, id: 'elsewhere', createdAt: clock.now() };
    await adapter.createSession(other);
    const heard: SessionEvent[] = [];
    const stop = onSessionEvent((event) => {
      heard.push(event);
    });
    const done = unwrap(await remove(mine.code()).finally(stop));
    expect((await adapter.listSessions(id)).map((session) => session.id)).toEqual([
      done.session.id,
    ]);
    expect(heard.map(({ kind }) => kind)).toEqual(['ended-for-user', 'rotated']);
    expect(heard.at(-1)).toMatchObject({ from: here.session.id, to: done.session.id });
    expect((await authenticate(auth, done.token)).id).toBe(id);
  });

  test('without its code, or with a wrong or spent one, nothing changes', async () => {
    const { auth, clock, id, mine, here, stored, remove } = await enrolledWorld();
    const before = await stored();
    const wrong = mine.code() === '000000' ? '111111' : '000000';
    // The code of this window, and a sign-in somewhere had it first.
    const shown = mine.code();
    expect(await auth.totpReplay.claim(id, totpStep(clock.now()), clock.now())).toBe(true);
    for (const currentCode of ['', '   ', wrong, shown, 'aaaa-bbbb']) {
      const refused = await caught(() => remove(currentCode));
      expect(refused?.code).toBe('X_MFA_REQUIRED');
      expect(refused?.fix).toContain('removeTotpEnrolment(');
      expect(refused?.meta?.['field']).toBe('currentCode');
    }
    expect(await stored()).toEqual(before);
    expect((await authenticate(auth, here.token)).roles).toEqual(['owner']);
  });

  test('wrong codes lock the account, as wrong ones at a sign-in do', async () => {
    const { auth, enter, mine, stored, remove } = await enrolledWorld();
    const wrong = mine.code() === '000000' ? '111111' : '000000';
    const codes: (string | undefined)[] = [];
    for (let guess = 0; guess <= auth.rateLimit.maxAttempts; guess += 1) {
      codes.push((await caught(() => remove(wrong)))?.code);
    }
    expect(new Set(codes.slice(0, -1))).toEqual(new Set(['X_MFA_REQUIRED']));
    expect(codes.at(-1)).toBe('X_ACCOUNT_LOCKED');
    // One count for both doors, and the right code opens neither now.
    expect((await caught(() => enter(AWAY)))?.code).toBe('X_ACCOUNT_LOCKED');
    expect((await caught(() => remove(mine.code())))?.code).toBe('X_ACCOUNT_LOCKED');
    expect((await stored()).mfaSecret).not.toBeNull();
  });

  test('the phone is lost: a recovery code does, and is not gone where the write fails', async () => {
    const { adapter, here, stored, remove } = await enrolledWorld();
    const [code = ''] = here.recoveryCodes;
    const failed = new Error('the connection is gone');
    beforeFactorWrite(adapter, () => Promise.reject(failed));
    expect(await remove(code).catch((thrown: unknown) => thrown)).toBe(failed);
    expect((await stored()).recoveryCodeHashes).toHaveLength(10);
    unwrap(await remove(code.toLowerCase()));
    expect((await stored()).mfaSecret).toBeNull();
  });

  test('of two at once one takes it off, and the session of the other is over', async () => {
    const { adapter, mine, here, stored, remove } = await enrolledWorld();
    const [code = ''] = here.recoveryCodes;
    beforeFactorWrite(adapter, () => remove(code));
    // No code is asked for: there is no phone left that shows one.
    expect((await caught(() => remove(mine.code())))?.code).toBe('X_UNAUTHENTICATED');
    expect((await stored()).mfaSecret).toBeNull();
    expect(await adapter.listSessions(here.actor.id)).toHaveLength(1);
  });

  test('an account with no authenticator is left as it is', async () => {
    const world = await factorWorld();
    const { actor, token } = await world.enter(HOME);
    // Whatever its adapter can write: there is nothing to write.
    const older = {
      ...world.auth,
      adapter: adapterWith(world.adapter, { replaceSecondFactor: undefined }),
    };
    for (const auth of [world.auth, older]) {
      expect(await removeTotpEnrolment(auth, { actor, currentCode: '000000' })).toBeNull();
    }
    expect((await authenticate(world.auth, token)).id).toBe(world.id);
  });

  test('an adapter with no such write is refused before a code is spent on it', async () => {
    const { auth, adapter, clock, id, mine, here, stored } = await enrolledWorld();
    const older = { ...auth, adapter: adapterWith(adapter, { replaceSecondFactor: undefined }) };
    const removing = { actor: here.actor, currentCode: mine.code(), ip: HOME };
    const refused = await caught(() => removeTotpEnrolment(older, removing));
    expect(refused?.code).toBe('X_CONFIG_INVALID');
    expect(await auth.totpReplay.claim(id, totpStep(clock.now()), clock.now())).toBe(true);
    expect((await stored()).mfaSecret).not.toBeNull();
  });

  test('somebody with no session of their own takes nothing off: a key, or one impersonating them', async () => {
    const { adapter, id, mine, here, stored, remove } = await enrolledWorld();
    const { sessionId: _none, ...keyed } = here.actor;
    const operator = { actorId: 'support-1', actorKind: 'user' } as const;
    for (const actor of [keyed, { ...here.actor, onBehalfOf: operator }]) {
      expect((await caught(() => remove(mine.code(), actor)))?.code).toBe('X_UNAUTHENTICATED');
    }
    expect((await stored()).mfaSecret).not.toBeNull();
    expect(await adapter.listSessions(id)).toHaveLength(1);
  });

  test('somebody the rule names is held back from then on, in the answer and in the next request', async () => {
    const { auth, mine, remove } = await enrolledWorld(() => true);
    const done = unwrap(await remove(mine.code()));
    for (const actor of [done.actor, await authenticate(auth, done.token)]) {
      expect(owesMfaEnrolment(actor)).toBe(true);
      expect(actor.roles).toEqual([]);
    }
    expect(done.session.mfaSatisfied).toBe(false);
  });

  test('so is somebody given a role the rule names while the write waited', async () => {
    const { auth, adapter, id, mine, remove } = await enrolledWorld((user) =>
      user.roles.includes('admin'),
    );
    beforeFactorWrite(adapter, () => adapter.updateUser(id, { roles: ['admin'] }));
    const done = unwrap(await remove(mine.code()));
    for (const actor of [done.actor, await authenticate(auth, done.token)]) {
      expect(owesMfaEnrolment(actor)).toBe(true);
      expect(actor.roles).toEqual([]);
    }
    // One decision for both: the session says that something is owed, as it is stored and as it is answered.
    expect(done.session.mfaSatisfied).toBe(false);
    expect((await adapter.getSession(done.session.id))?.mfaSatisfied).toBe(false);
  });

  test('an adapter that writes either way answers an actor that is held back all the same', async () => {
    const { auth, adapter, id, mine, here } = await enrolledWorld((user) =>
      user.roles.includes('admin'),
    );
    const older = writing(adapter, async (userId, expected, next, goesOn) => {
      await adapter.updateUser(id, { roles: ['admin'] });
      const { judged: _unknown, ...swap } = unwrap(goesOn ?? null);
      return [userId, expected, next, swap];
    });
    const removing = { actor: here.actor, currentCode: mine.code(), ip: HOME };
    const done = unwrap(await removeTotpEnrolment({ ...auth, adapter: older }, removing));
    expect(owesMfaEnrolment(done.actor)).toBe(true);
    expect(done.actor.roles).toEqual([]);
  });

  // There is no way back from that write, and with the session it ended gone too, a throw would leave them none.
  test('and where the rule fails after such a write, the person has their session, held back', async () => {
    const away = new AuthError({ code: 'X_CONFIG_INVALID', cause: 'a fixture', fix: 'none' });
    const { auth, adapter, id, mine, here } = await enrolledWorld((user) => {
      if (user.roles.includes('admin')) throw away;
      return false;
    });
    const older = writing(adapter, async (userId, expected, next, goesOn) => {
      await adapter.updateUser(id, { roles: ['admin'] });
      const { judged: _unknown, ...swap } = unwrap(goesOn ?? null);
      return [userId, expected, next, swap];
    });
    const error = spyOn(logger, 'error').mockImplementation(() => undefined);
    try {
      const removing = { actor: here.actor, currentCode: mine.code(), ip: HOME };
      const done = unwrap(await removeTotpEnrolment({ ...auth, adapter: older }, removing));
      expect(owesMfaEnrolment(done.actor)).toBe(true);
      expect(done.cookie).toContain(done.token);
      expect(error.mock.calls).toMatchObject([
        ['auth.mfa.rule_failed_after_write', { userId: id, code: 'X_CONFIG_INVALID' }],
      ]);
      await adapter.updateUser(id, { roles: ['owner'] });
      expect((await authenticate(auth, done.token)).id).toBe(id);
    } finally {
      error.mockRestore();
    }
  });

  // The last write is held to the account the rule was asked about like the first: past it there is no way back.
  test('an account changed before every write keeps its authenticator, and its owner tries again', async () => {
    const away = new AuthError({ code: 'X_CONFIG_INVALID', cause: 'a fixture', fix: 'none' });
    const { auth, adapter, clock, id, mine, here, stored, remove } = await enrolledWorld((user) => {
      if (user.roles.includes('admin')) throw away;
      return false;
    });
    const before = await stored();
    const comes = ['editor', 'author', 'owner', 'admin'];
    let writes = 0;
    const raced = writing(adapter, async (...change) => {
      const role = comes[writes] ?? expect.unreachable('it was written over a fifth change');
      writes += 1;
      await adapter.updateUser(id, { roles: [role] });
      return change;
    });
    for (const code of [mine.code(), here.recoveryCodes[0] ?? '']) {
      writes = 0;
      const removing = { actor: here.actor, currentCode: code, ip: HOME };
      const refused = await caught(() =>
        removeTotpEnrolment({ ...auth, adapter: raced }, removing),
      );
      expect(refused?.code).toBe('X_MFA_REQUIRED');
      expect(refused?.meta?.['field']).toBe('currentCode');
      expect(refused?.callerFix).toContain('try again');
      expect(writes).toBe(comes.length);
      expect(await stored()).toEqual({ ...before, roles: ['admin'] });
      expect((await adapter.listSessions(id)).map((session) => session.id)).toEqual([
        here.session.id,
      ]);
      await adapter.updateUser(id, { roles: ['owner'] });
    }
    expect((await authenticate(auth, here.token)).id).toBe(id);
    // And that is the way on: the next code, on an account nobody changes.
    clock.advance(60_000);
    unwrap(await remove(mine.code()));
    expect((await stored()).mfaSecret).toBeNull();
  });

  test('a rule that fails on the account as it is written leaves everything as it was', async () => {
    const away = new AuthError({ code: 'X_CONFIG_INVALID', cause: 'a fixture', fix: 'none' });
    const { auth, adapter, id, mine, here, stored, remove } = await enrolledWorld((user) => {
      if (user.roles.includes('admin')) throw away;
      return false;
    });
    const before = await stored();
    beforeFactorWrite(adapter, () => adapter.updateUser(id, { roles: ['admin'] }));
    expect(await caught(() => remove(mine.code()))).toBe(away);
    expect(await stored()).toEqual({ ...before, roles: ['admin'] });
    expect((await adapter.listSessions(id)).map((session) => session.id)).toEqual([
      here.session.id,
    ]);
    await adapter.updateUser(id, { roles: ['owner'] });
    expect((await authenticate(auth, here.token)).id).toBe(id);
  });
});
