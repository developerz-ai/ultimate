// Replacing an authenticator: `confirmTotpEnrolment` on an account that has one. A session says it needed no
// code when it was opened, never that this account's was shown, so the one in use is asked for again: its
// code, or a recovery code where the phone is lost. Checked, spent and throttled as at a sign-in.

import { describe, expect, test } from 'bun:test';
import { authenticate, defineAuth, login } from './auth';
import { caught, FAST_PARAMS } from './auth-fixture';
import { totpStep } from './mfa';
import { completeMfa } from './mfa-challenge';
import { openTotpSecret, saveTotpSecret } from './mfa-secret';
import { AWAY, factorWorld, HOME } from './second-factor-fixture';
import { confirmTotpEnrolment } from './totp-enrolment';

const unwrap = <T>(value: T | null): T => value ?? expect.unreachable('the code was the right one');

/** An owner whose authenticator is set, and a session older than it: opened with the password alone. */
async function enrolledWorld() {
  const world = await factorWorld();
  const old = await world.enter(AWAY);
  const mine = world.phone();
  // The documented call up to 33.4, which leaves the sessions of whom no rule names standing.
  await saveTotpSecret(world.auth, world.id, mine.secret);
  const secretNow = async () => {
    const { mfaSecret } =
      (await world.adapter.findUserById(world.id)) ?? expect.unreachable('gone');
    return await openTotpSecret(mfaSecret ?? '');
  };
  return { ...world, old, mine, secretNow };
}

describe('confirmTotpEnrolment, where an authenticator is already set', () => {
  test('a session older than it swaps nothing without its code, whatever the session says', async () => {
    const { auth, old, mine, phone, confirm, secretNow } = await enrolledWorld();
    expect(old.session.mfaSatisfied).toBe(true);
    for (const currentCode of [undefined, '', '   ']) {
      const refused = await caught(() => confirm(old.actor, phone(), currentCode));
      expect(refused?.code).toBe('X_MFA_REQUIRED');
      expect(refused?.cause).toContain('already has an authenticator');
      expect(refused?.fix).toContain('currentCode');
      // No sign-in is under way, so there is no challenge to follow.
      expect(refused?.meta?.['challenge']).toBeUndefined();
    }
    expect(await secretNow()).toBe(mine.secret);
    expect((await authenticate(auth, old.token)).roles).toEqual(['owner']);
  });

  test('its code swaps it, spent like any other, and a wrong or spent one does not', async () => {
    const { auth, clock, id, enter, old, mine, phone, confirm, secretNow } = await enrolledWorld();
    const next = phone();
    const wrong = mine.code() === '000000' ? '111111' : '000000';
    expect((await caught(() => confirm(old.actor, next, wrong)))?.code).toBe('X_MFA_REQUIRED');
    // Seen over a shoulder at the last sign-in.
    const seen = mine.code();
    const challenge = String((await caught(() => enter(HOME)))?.meta?.['challenge']);
    await completeMfa(auth, challenge, seen);
    expect((await caught(() => confirm(old.actor, next, seen)))?.code).toBe('X_MFA_REQUIRED');
    expect(await secretNow()).toBe(mine.secret);

    clock.advance(30_000);
    const done = unwrap(await confirm(old.actor, next, mine.code()));
    expect(await secretNow()).toBe(next.secret);
    expect(done.recoveryCodes).toHaveLength(10);
    // One window, both codes: the new phone's is spent with it.
    expect(await auth.totpReplay.claim(id, totpStep(clock.now()), clock.now())).toBe(false);
  });

  test('the phone is lost: a recovery code does in its place, once', async () => {
    const { adapter, clock, id, old, phone, confirm, secretNow } = await enrolledWorld();
    const kept = phone();
    // Codes of their own, from a first enrolment by the call that makes them.
    await adapter.updateUser(id, { mfaSecret: null });
    const first = unwrap(await confirm(old.actor, kept));
    clock.advance(60_000);
    const [code = '', other = ''] = first.recoveryCodes;
    const second = unwrap(await confirm(first.actor, phone(), code.toLowerCase()));
    clock.advance(60_000);
    for (const gone of [code, other]) {
      expect((await caught(() => confirm(second.actor, phone(), gone)))?.code).toBe(
        'X_MFA_REQUIRED',
      );
    }
    expect(await secretNow()).not.toBe(kept.secret);
  });

  test('a typo in the new code spends neither the current one nor a recovery code', async () => {
    const { id, adapter, old, mine, phone, confirm } = await enrolledWorld();
    const next = phone();
    const typo = {
      secret: next.secret,
      code: () => (next.code() === '000000' ? '111111' : '000000'),
    };
    expect(await confirm(old.actor, typo, mine.code())).toBeNull();
    expect((await adapter.listSessions(id)).length).toBe(1);
    expect(unwrap(await confirm(old.actor, next, mine.code())).actor.id).toBe(id);
  });

  test('guesses are counted with the sign-in’s: the account locks, and at the same number', async () => {
    const world = await enrolledWorld();
    const auth = defineAuth({
      adapter: world.adapter,
      clock: world.clock,
      password: { params: FAST_PARAMS },
      rateLimit: { maxAttempts: 3 },
    });
    const next = world.phone();
    const guess = (currentCode: string) =>
      caught(() =>
        confirmTotpEnrolment(auth, {
          actor: world.old.actor,
          secret: next.secret,
          code: next.code(),
          currentCode,
          ip: AWAY,
        }),
      );
    const codes: (string | undefined)[] = [];
    for (let at = 0; at < 4; at += 1) codes.push((await guess(`00000${at}`))?.code);
    expect(codes).toEqual([
      'X_MFA_REQUIRED',
      'X_MFA_REQUIRED',
      'X_MFA_REQUIRED',
      'X_ACCOUNT_LOCKED',
    ]);
    // The right one too, until the lock is over: there is no guessing on past it.
    expect((await guess(world.mine.code()))?.code).toBe('X_ACCOUNT_LOCKED');
    expect(await world.secretNow()).toBe(world.mine.secret);
    // And with the address's, whoever it tries next.
    const from = async (ip: string) =>
      (await caught(() => login(auth, { email: 'eve@corp.test', password: 'whatever-12', ip })))
        ?.code;
    expect([await from(AWAY), await from(HOME)]).toEqual(['X_ACCOUNT_LOCKED', 'X_UNAUTHENTICATED']);
  });

  test('an account with none set enrols as before, and a currentCode nobody asked for is not read', async () => {
    const { enter, phone, confirm } = await factorWorld();
    const { actor } = await enter(HOME);
    expect(unwrap(await confirm(actor, phone(), 'nonsense')).session.mfaSatisfied).toBe(true);
  });
});
