// Two enrolments of one account at once: the first to write is the one that counts, and only it is told so.
// Somebody told "enrolled" whose phone was written over a moment later is locked out by their own success.

import { describe, expect, test } from 'bun:test';
import { installLogSink } from '@ultimat3/core';
import { dbUnavailable, driverError, pgliteClient, withTransaction } from '@ultimat3/db';
import type { AuthAdapter } from './adapter';
import { type Auth, authenticate, type LoginResult } from './auth';
import { adapterWith, caught } from './auth-fixture';
import { authWriteFailed } from './errors';
import { refusal } from './live-database-fixture';
import { recoveryCodeHash, type TotpReplayGuard, totpStep } from './mfa';
import { completeMfa } from './mfa-challenge';
import type { MfaRequiredFor } from './mfa-enrolment';
import { openTotpSecret, saveTotpSecret } from './mfa-secret';
import { revokeUserSessions } from './revocation';
import { AWAY, beforeFactorWrite, diesAfter, factorWorld, HOME } from './second-factor-fixture';
import { onSessionEvent, type SessionEvent } from './session-events';
import { type ConfirmedTotpEnrolment, confirmTotpEnrolment } from './totp-enrolment';

const unwrap = <T>(value: T | null): T => value ?? expect.unreachable('the code was the right one');

async function claimWorld(requiredFor?: MfaRequiredFor) {
  const world = await factorWorld(requiredFor);
  const factorNow = async () => {
    const { mfaSecret, recoveryCodeHashes } =
      (await world.adapter.findUserById(world.id)) ?? expect.unreachable('the owner');
    return {
      secret: mfaSecret === null ? null : await openTotpSecret(mfaSecret),
      codes: recoveryCodeHashes,
    };
  };
  return { ...world, factorNow };
}

describe('two enrolments of one account at once', () => {
  test('the first to write wins, and the other is asked for its code: neither is told a lie', async () => {
    const { auth, adapter, id, enter, phone, confirm, factorNow } = await claimWorld();
    const owner = await enter(HOME);
    const [mine, theirs] = [phone(), phone()];
    let other: ConfirmedTotpEnrolment | null = null;
    // Signed in after the owner's call began, on the account as it was: no code is asked of them.
    beforeFactorWrite(adapter, async () => {
      other = await confirm((await enter(AWAY)).actor, { ...theirs, code: () => theirs.code(1) });
    });
    const refused = await caught(() => confirm(owner.actor, mine));
    expect(refused?.code).toBe('X_MFA_REQUIRED');
    expect(refused?.cause).toContain('while this call was under way');
    expect(refused?.meta).toEqual({ field: 'currentCode' });

    const first = unwrap(other as ConfirmedTotpEnrolment | null);
    expect(await factorNow()).toEqual({
      secret: theirs.secret,
      codes: first.recoveryCodes.map(recoveryCodeHash),
    });
    // Whom it told "enrolled" is: that session is the one left, and it works.
    expect((await adapter.listSessions(id)).map((one) => one.id)).toEqual([first.session.id]);
    expect((await authenticate(auth, first.token)).roles).toEqual(['owner']);
  });

  test('a bare write that read none is refused once the owner has one: phone, codes and session stand', async () => {
    const { auth, adapter, id, enter, phone, confirm, factorNow } = await claimWorld(() => true);
    const mine = phone();
    let done: ConfirmedTotpEnrolment | null = null;
    beforeFactorWrite(adapter, async () => {
      done = await confirm((await enter(HOME)).actor, mine);
    });
    const refused = await caught(() => saveTotpSecret(auth, id, phone().secret));
    expect(refused?.code).toBe('X_MFA_REQUIRED');
    expect(refused?.cause).toContain('while this call was under way');
    const kept = unwrap(done as ConfirmedTotpEnrolment | null);
    expect(await factorNow()).toEqual({
      secret: mine.secret,
      codes: kept.recoveryCodes.map(recoveryCodeHash),
    });
    expect((await authenticate(auth, kept.token)).roles).toEqual(['owner']);
  });

  test('the bare write ends the sessions in the step that stores it, or is refused with nothing changed', async () => {
    const { auth, adapter, id, enter, phone, factorNow } = await claimWorld(() => true);
    const { token } = await enter(HOME);
    const { secret } = phone();
    const older = { ...auth, adapter: adapterWith(adapter, { replaceSecondFactor: undefined }) };
    expect((await caught(() => saveTotpSecret(older, id, secret)))?.code).toBe('X_CONFIG_INVALID');
    expect((await authenticate(auth, token)).id).toBe(id);
    const dying = diesAfter(auth, 'replaceSecondFactor');
    void saveTotpSecret(dying.auth, id, secret);
    await dying.died;
    expect(await factorNow()).toEqual({ secret, codes: [] });
    expect(await adapter.listSessions(id)).toEqual([]);
  });

  test('an adapter with no such write is refused, and no code of the owner’s is spent on it', async () => {
    const { auth, adapter, clock, id, enter, phone, factorNow } = await claimWorld();
    const older: Auth = {
      ...auth,
      adapter: adapterWith(adapter, { replaceSecondFactor: undefined }),
    };
    const { actor, token } = await enter(HOME);
    const mine = phone();
    const refused = await caught(() =>
      confirmTotpEnrolment(older, { actor, secret: mine.secret, code: mine.code() }),
    );
    expect(refused?.code).toBe('X_CONFIG_INVALID');
    expect(refused?.fix).toContain('replaceSecondFactor');
    expect(await auth.totpReplay.claim(id, totpStep(clock.now()), clock.now())).toBe(true);
    expect(await factorNow()).toEqual({ secret: null, codes: [] });
    expect((await authenticate(auth, token)).id).toBe(id);
  });

  test('a session ended while it enrols leaves the account as it was', async () => {
    const { auth, adapter, clock, id, enter, phone, confirm, factorNow } = await claimWorld();
    const signOut = () => revokeUserSessions(auth, id, 'signed out everywhere');
    const { actor } = await enter(AWAY);
    beforeFactorWrite(adapter, signOut);
    expect((await caught(() => confirm(actor, phone())))?.code).toBe('X_UNAUTHENTICATED');
    expect(await factorNow()).toEqual({ secret: null, codes: [] });

    // Where it replaces one too, and the recovery code it was shown stays spent.
    clock.advance(30_000);
    const mine = phone();
    const first = unwrap(await confirm((await enter(HOME)).actor, mine));
    clock.advance(60_000);
    const [spent = '', elsewhere = '', ...left] = first.recoveryCodes;
    // And one that somebody signs in with meanwhile: what this call read is no copy to put back.
    beforeFactorWrite(adapter, async () => {
      const challenge = String((await caught(() => enter(AWAY)))?.meta?.['challenge']);
      await completeMfa(auth, challenge, elsewhere);
      await signOut();
    });
    const refused = await caught(() => confirm(first.actor, phone(), spent));
    expect(refused?.code).toBe('X_UNAUTHENTICATED');
    // The one shown to replace the phone goes with the write that replaces it, and there was none.
    expect(await factorNow()).toEqual({
      secret: mine.secret,
      codes: [spent, ...left].map(recoveryCodeHash),
    });
  });

  test('the last recovery code is not lost to a write that fails: it still replaces the phone', async () => {
    const { auth, adapter, clock, id, enter, phone, confirm, factorNow } = await claimWorld();
    const lost = phone();
    const first = unwrap(await confirm((await enter(HOME)).actor, lost));
    const [last = ''] = first.recoveryCodes;
    await adapter.updateUser(id, { recoveryCodeHashes: [recoveryCodeHash(last)] });
    clock.advance(60_000);
    const down: Auth = {
      ...auth,
      adapter: adapterWith(adapter, {
        replaceSecondFactor: async () => {
          throw authWriteFailed('replaceSecondFactor', 'x_users');
        },
      }),
    };
    const next = phone();
    const input = { actor: first.actor, secret: next.secret, currentCode: last };
    const failed = await caught(() => confirmTotpEnrolment(down, { ...input, code: next.code() }));
    expect(failed?.code).toBe('X_AUTH_WRITE_FAILED');
    expect(await factorNow()).toEqual({ secret: lost.secret, codes: [recoveryCodeHash(last)] });
    clock.advance(30_000);
    unwrap(await confirmTotpEnrolment(auth, { ...input, code: next.code() }));
    expect((await factorNow()).secret).toBe(next.secret);
  });

  test('one that somebody signs in with meanwhile replaces nothing: a code is good once', async () => {
    const { auth, adapter, clock, enter, phone, confirm, factorNow } = await claimWorld();
    const mine = phone();
    const first = unwrap(await confirm((await enter(HOME)).actor, mine));
    clock.advance(60_000);
    const [code = '', ...left] = first.recoveryCodes;
    beforeFactorWrite(adapter, async () => {
      const challenge = String((await caught(() => enter(AWAY)))?.meta?.['challenge']);
      await completeMfa(auth, challenge, code);
    });
    const refused = await caught(() => confirm(first.actor, phone(), code));
    expect(refused?.code).toBe('X_MFA_REQUIRED');
    expect(refused?.cause).toContain('already used');
    expect(await factorNow()).toEqual({ secret: mine.secret, codes: left.map(recoveryCodeHash) });
  });

  test('listeners hear what the write did, once it did it: of two at once, the loser says nothing', async () => {
    const { adapter, id, enter, phone, confirm } = await claimWorld();
    const owner = await enter(HOME);
    const heard: SessionEvent[] = [];
    let other: ConfirmedTotpEnrolment | null = null;
    const theirs = phone();
    const release = onSessionEvent((event) => void heard.push(event));
    try {
      let from = '';
      beforeFactorWrite(adapter, async () => {
        const { actor, session } = await enter(AWAY);
        from = session.id;
        expect(heard).toEqual([]);
        other = await confirm(actor, { ...theirs, code: () => theirs.code(1) });
      });
      expect((await caught(() => confirm(owner.actor, phone())))?.code).toBe('X_MFA_REQUIRED');
      const to = (other as ConfirmedTotpEnrolment | null)?.session.id ?? 'nobody won';
      // Every other one is over, and then what hangs off the one that goes on moves to its new id.
      expect(heard).toEqual([
        { kind: 'ended-for-user', userId: id, keepSessionId: from },
        { kind: 'rotated', userId: id, from, to },
      ]);
    } finally {
      release();
    }
  });

  test('whoever signs in with the new authenticator while a listener is slow stays signed in', async () => {
    const { auth, adapter, id, enter, phone, confirm } = await claimWorld();
    const [owner, mine] = [await enter(HOME), phone()];
    const heard: string[] = [];
    const fresh: LoginResult[] = [];
    const release = onSessionEvent(async ({ kind }) => {
      heard.push(kind);
      if (kind !== 'rotated') return;
      const challenge = String((await caught(() => enter(AWAY)))?.meta?.['challenge']);
      fresh.push(await completeMfa(auth, challenge, mine.code(1)));
    });
    try {
      const done = unwrap(await confirm(owner.actor, mine));
      const [second] = fresh;
      if (second === undefined) return expect.unreachable('the listener signed nobody in');
      expect((await authenticate(auth, second.token)).roles).toEqual(['owner']);
      expect((await adapter.listSessions(id)).map((one) => one.id).sort()).toEqual(
        [done.session.id, second.session.id].sort(),
      );
      // Nor is it said to be over, to whoever keeps something per session.
      expect(heard).toEqual(['ended-for-user', 'rotated']);
    } finally {
      release();
    }
  });

  test('a session that ran out is given no new life: not as it is read, nor as it is written over', async () => {
    const { auth, adapter, clock, id, enter, phone, confirm } = await claimWorld();
    const { idleTtlMs } = auth.sessions.policy;
    const idle = await enter(HOME);
    clock.advance(idleTtlMs);
    // The request was let in before it ran out, and carries the actor it was given then.
    expect((await caught(() => confirm(idle.actor, phone())))?.code).toBe('X_UNAUTHENTICATED');

    const { actor } = await enter(HOME);
    const mine = phone();
    // As long in the queue for the check before the write.
    const slow: Auth = {
      ...auth,
      totpReplay: {
        ...auth.totpReplay,
        claim: async () => {
          clock.advance(idleTtlMs);
          return true;
        },
      },
    };
    const attempt = () =>
      confirmTotpEnrolment(slow, { actor, secret: mine.secret, code: mine.code() });
    expect((await caught(attempt))?.code).toBe('X_UNAUTHENTICATED');
    expect((await adapter.findUserById(id))?.mfaSecret).toBeNull();
  });

  test('the cookie ends with the session, however long a listener took', async () => {
    const { clock, enter, phone, confirm } = await claimWorld();
    const { actor, session } = await enter(HOME);
    const release = onSessionEvent(({ kind }) => {
      if (kind === 'rotated') clock.advance(20_000);
    });
    try {
      const { cookie } = unwrap(await confirm(actor, phone()));
      const left = (session.absoluteExpiresAt.getTime() - clock.now().getTime()) / 1000;
      expect(cookie).toContain(`Max-Age=${left}`);
    } finally {
      release();
    }
  });

  test('a listener that fails is told again, and fails no enrolment that is written', async () => {
    const { auth, enter, phone, confirm } = await claimWorld();
    const [here, there] = [await enter(HOME), await enter(AWAY)];
    let told = 0;
    const release = onSessionEvent(({ kind }) => {
      if (kind !== 'ended-for-user') return;
      told += 1;
      if (told === 1) throw authWriteFailed('the push store', 'x_push_subscriptions');
    });
    try {
      const done = unwrap(await confirm(here.actor, phone()));
      expect(told).toBe(2);
      expect((await authenticate(auth, done.token)).roles).toEqual(['owner']);
      expect((await caught(() => authenticate(auth, there.token)))?.code).toBe('X_UNAUTHENTICATED');
    } finally {
      release();
    }
  });

  test('a write broken off to end a deadlock is asked again; no other failure is, nor one in a transaction', async () => {
    const { auth, adapter, clock, id, enter, phone } = await claimWorld();
    const { actor } = await enter(HOME);
    const broken = driverError('the swap', { code: '40P01', message: 'deadlock detected' });
    const failing = (times: number, error: unknown) => {
      let asked = 0;
      const replaceSecondFactor: AuthAdapter['replaceSecondFactor'] = async (...change) => {
        asked += 1;
        if (asked <= times) throw error;
        return await adapter.replaceSecondFactor(...change);
      };
      const own: Auth = { ...auth, adapter: adapterWith(adapter, { replaceSecondFactor }) };
      const mine = phone();
      clock.advance(30_000);
      const enrol = () =>
        confirmTotpEnrolment(own, { actor, secret: mine.secret, code: mine.code() });
      return { enrol, asked: () => asked };
    };
    const lost = failing(1, dbUnavailable('the answer was lost'));
    expect(await refusal(lost.enrol())).toBe('X_DB_UNAVAILABLE');
    expect(lost.asked()).toBe(1);

    const client = pgliteClient();
    try {
      const inside = failing(1, broken);
      const run = withTransaction(inside.enrol, { client });
      expect(await refusal(run)).toBe('X_DB_SERIALIZATION_FAILURE');
      expect(inside.asked()).toBe(1);
    } finally {
      await client.close();
    }
    const always = failing(9, broken);
    expect(await refusal(always.enrol())).toBe('X_DB_SERIALIZATION_FAILURE');
    expect(always.asked()).toBe(3);
    expect((await adapter.findUserById(id))?.mfaSecret).toBeNull();

    const twice = failing(2, broken);
    unwrap(await twice.enrol());
    expect(twice.asked()).toBe(3);
  }, 30_000);

  test('one that never works fails no enrolment either: the codes are still to be shown, and it is logged', async () => {
    const { auth, enter, phone, confirm } = await claimWorld();
    const { actor } = await enter(HOME);
    const lines: string[] = [];
    const releases = [
      installLogSink((line) => void lines.push(line)),
      onSessionEvent(({ kind }) => {
        if (kind === 'ended-for-user') throw authWriteFailed('the push store', 'x_push');
      }),
    ];
    try {
      const done = unwrap(await confirm(actor, phone()));
      expect(done.recoveryCodes).toHaveLength(10);
      expect((await authenticate(auth, done.token)).roles).toEqual(['owner']);
      expect(lines.join('')).toContain('auth.session.check_after_commit_failed');
    } finally {
      for (const release of releases) release();
    }
  }, 10_000);
});

describe('a process that dies the moment the authenticator is written', () => {
  // The rule switched on after somebody signed in: held back until the account had an authenticator, a
  // session with the password alone was good again, roles and all, once it did.
  test.each([
    ['the rule came after the session', true],
    ['no rule names them', false],
  ])('%s: no session is left that never showed a code', async (_, ruled) => {
    let on = false;
    const { auth, adapter, id, enter, phone } = await factorWorld(() => on);
    const lifted = await enter(AWAY);
    on = ruled;
    const { actor } = await enter(HOME);
    const { secret, code } = phone();
    const dying = diesAfter(auth, 'replaceSecondFactor');
    void confirmTotpEnrolment(dying.auth, { actor, secret, code: code() });
    await dying.died;
    expect((await adapter.findUserById(id))?.mfaSecret).not.toBeNull();
    expect((await caught(() => authenticate(auth, lifted.token)))?.code).toBe('X_UNAUTHENTICATED');
    for (const { mfaSatisfied } of await adapter.listSessions(id)) expect(mfaSatisfied).toBe(true);
  });

  test('a sign-in under way under the rule is worth nothing by itself: it says it showed none', async () => {
    const { auth, adapter, enter, phone } = await factorWorld(() => true);
    const { actor } = await enter(HOME);
    const { secret, code } = phone();
    const late: LoginResult[] = [];
    // Past its own look at the account, and unseen by the write: as a session of the same moment is.
    const write = adapter.replaceSecondFactor.bind(adapter);
    adapter.replaceSecondFactor = async (...change) => {
      const session = await enter(AWAY);
      const answer = await write(...change);
      await adapter.createSession(session.session);
      late.push(session);
      return answer;
    };
    const dying = diesAfter(auth, 'replaceSecondFactor');
    void confirmTotpEnrolment(dying.auth, { actor, secret, code: code() });
    await dying.died;
    expect((await authenticate(auth, late[0]?.token ?? '')).roles).toEqual([]);
  });
});

describe('what `null` has cost', () => {
  test('no recovery code: the new phone’s step was spent, and the code still replaces it after', async () => {
    const { auth, clock, id, enter, phone, confirm, factorNow } = await claimWorld();
    const first = unwrap(await confirm((await enter(HOME)).actor, phone()));
    clock.advance(60_000);
    const [code = ''] = first.recoveryCodes;
    const next = phone();
    // As the last sign-in in this window leaves it, whichever phone showed the code.
    await auth.totpReplay.claim(id, totpStep(clock.now()), clock.now());
    expect(await confirm(first.actor, next, code)).toBeNull();
    clock.advance(30_000);
    expect(await confirm(first.actor, next, code)).not.toBeNull();
    expect((await factorNow()).secret).toBe(next.secret);
  });

  test('nor the current code, where the two are of two windows and the new phone’s is spent', async () => {
    const { auth, clock, id, enter, phone, confirm, factorNow } = await claimWorld();
    const old = phone();
    const first = unwrap(await confirm((await enter(HOME)).actor, old));
    clock.advance(60_000);
    const [next, step] = [phone(), totpStep(clock.now())];
    // Signed in with by a phone half a minute ahead. The new one is as far ahead, and shows that window's code.
    await auth.totpReplay.claim(id, step + 1, clock.now());
    const current = old.code();
    expect(await confirm(first.actor, { ...next, code: () => next.code(1) }, current)).toBeNull();
    // The page kept what was typed for the old phone, and only the new one's code is asked for again.
    const again = { ...next, code: () => next.code(-1) };
    expect(await confirm(first.actor, again, current)).not.toBeNull();
    expect((await factorNow()).secret).toBe(next.secret);
  });

  // Whatever the guard was asked before: a sign-in elsewhere takes the new phone's step right ahead of that call.
  test.each([
    ['the guard of the framework', 0, true],
    ['the guard of the framework', 1, true],
    ['a guard of the app’s that claims one step at a time', 0, false],
    ['a guard of the app’s that claims one step at a time', 1, false],
  ] as const)(
    'nor the current code, spent meanwhile: %s, before its call %i',
    async (_, before, ours) => {
      const { auth, clock, id, enter, phone, confirm } = await claimWorld();
      const old = phone();
      const first = unwrap(await confirm((await enter(HOME)).actor, old));
      clock.advance(60_000);
      const [next, step, inner] = [phone(), totpStep(clock.now()), auth.totpReplay];
      let [calls, taken] = [0, false];
      const meanwhile = async <T>(call: () => T): Promise<Awaited<T>> => {
        if (calls++ === before) taken = await inner.claim(id, step + 1, clock.now());
        return await call();
      };
      const claim: TotpReplayGuard['claim'] = (...asked) => meanwhile(() => inner.claim(...asked));
      const totpReplay = new Proxy(ours ? inner : { claim }, {
        get: (guard, name) => {
          const member: unknown = Reflect.get(guard, name);
          if (!ours || typeof member !== 'function') return member;
          return (...asked: unknown[]) => meanwhile(() => member.apply(guard, asked) as unknown);
        },
      });
      const answer = await confirmTotpEnrolment(
        { ...auth, totpReplay },
        { actor: first.actor, secret: next.secret, code: next.code(1), currentCode: old.code() },
      );
      // Refused, and the current code is as good as it was; or the other one came too late, and it is replaced.
      expect(answer === null).toBe(taken);
      expect(await inner.claim(id, step, clock.now())).toBe(answer === null);
    },
  );

  test('nor a dead end, where the authenticator was taken off meanwhile: the next code is a first one’s', async () => {
    const { adapter, clock, id, enter, phone, confirm, factorNow } = await claimWorld();
    const old = phone();
    const first = unwrap(await confirm((await enter(HOME)).actor, old));
    clock.advance(60_000);
    const next = phone();
    beforeFactorWrite(adapter, () => adapter.updateUser(id, { mfaSecret: null }));
    // `currentCode` asked for again would be a code of a phone the account no longer has.
    expect(await confirm(first.actor, next, old.code())).toBeNull();
    clock.advance(30_000);
    expect(await confirm(first.actor, next, old.code())).not.toBeNull();
    expect((await factorNow()).secret).toBe(next.secret);
  });

  test('and a caller who guesses, locked out or not, spends no step of the owner’s', async () => {
    const { auth, clock, id, enter, phone, confirm } = await claimWorld();
    const first = unwrap(await confirm((await enter(HOME)).actor, phone()));
    const codes = new Set<string | undefined>();
    for (let guess = 0; guess < auth.rateLimit.maxAttempts + 1; guess += 1) {
      clock.advance(30_000);
      codes.add((await caught(() => confirm(first.actor, phone(), `WRONG-${guess}`)))?.code);
      expect(await auth.totpReplay.claim(id, totpStep(clock.now()), clock.now())).toBe(true);
    }
    expect([...codes]).toEqual(['X_MFA_REQUIRED', 'X_ACCOUNT_LOCKED']);
  });
});
