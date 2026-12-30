// The first authenticator of an account: a session alone is a cookie somebody may have lifted, and whoever
// adds the first phone locks the owner out. So it takes a recent sign-in, or the password.

import { describe, expect, test } from 'bun:test';
import type { LoginResult } from './auth';
import { caught, PASSWORD } from './auth-fixture';
import { totpStep } from './mfa';
import { completeMfa } from './mfa-challenge';
import { AWAY, doorsOf, type FactorWorld, factorWorld, HOME } from './second-factor-fixture';
import { rotateSession } from './session';
import { confirmTotpEnrolment, RECENT_SIGN_IN_MS } from './totp-enrolment';

const unwrap = <T>(value: T | null): T => value ?? expect.unreachable('the code was the right one');

/** `confirmTotpEnrolment` with a phone of the caller's own, and what a page puts beside its code. */
const adding = (
  { auth, phone }: FactorWorld,
  { actor }: Pick<LoginResult, 'actor'>,
  currentPassword?: string,
) => {
  const { secret, code } = phone();
  return () =>
    confirmTotpEnrolment(auth, { actor, secret, code: code(), currentPassword, ip: AWAY });
};
const secretOf = async ({ adapter, id }: FactorWorld) =>
  (await adapter.findUserById(id))?.mfaSecret ?? null;

describe('adding the first authenticator', () => {
  test('a cookie lifted from a session of this morning adds nobody’s phone', async () => {
    const world = await factorWorld();
    const { auth, adapter, clock, id } = world;
    const lifted = await world.enter(HOME);
    clock.advance(RECENT_SIGN_IN_MS + 1);
    for (const nothing of [undefined, '', '   ']) {
      const refused = await caught(adding(world, lifted, nothing));
      expect(refused?.code).toBe('X_MFA_REQUIRED');
      expect(refused?.cause).toContain('15 minutes');
      expect(refused?.callerFix).toContain('password');
      expect(refused?.meta).toEqual({ field: 'currentPassword' });
    }
    expect(await secretOf(world)).toBeNull();
    expect(await adapter.listSessions(id)).toHaveLength(1);
    // Nor is the window of the owner's own code spent on it.
    expect(await auth.totpReplay.claim(id, totpStep(clock.now()), clock.now())).toBe(true);
  });

  test('with the password it does, and a wrong one counts as one at the sign-in', async () => {
    const world = await factorWorld();
    const { auth, clock, enter } = world;
    const mine = await enter(HOME);
    clock.advance(RECENT_SIGN_IN_MS + 1);
    const codes: (string | undefined)[] = [];
    for (let guess = 0; guess <= auth.rateLimit.maxAttempts; guess += 1) {
      codes.push((await caught(adding(world, mine, `wrong-password-${guess}`)))?.code);
    }
    expect(new Set(codes.slice(0, -1))).toEqual(new Set(['X_MFA_REQUIRED']));
    expect(codes.at(-1)).toBe('X_ACCOUNT_LOCKED');
    // One count for both doors.
    expect((await caught(() => enter(HOME)))?.code).toBe('X_ACCOUNT_LOCKED');
    expect(await secretOf(world)).toBeNull();

    clock.advance(auth.rateLimit.lockoutMs + auth.rateLimit.windowMs);
    const done = unwrap(await adding(world, mine, PASSWORD)());
    expect(done.actor.roles).toEqual(['owner']);
    expect(await secretOf(world)).not.toBeNull();
  });

  test('a wrong code beside the right password is asked again, and costs no guess', async () => {
    const world = await factorWorld();
    const { auth, clock, phone } = world;
    const { actor } = await world.enter(HOME);
    clock.advance(RECENT_SIGN_IN_MS + 1);
    const { secret, code } = phone();
    const wrong = code() === '000000' ? '111111' : '000000';
    for (let time = 0; time <= auth.rateLimit.maxAttempts; time += 1) {
      const input = { actor, secret, code: wrong, currentPassword: 'not-it-at-all' };
      expect(await confirmTotpEnrolment(auth, input)).toBeNull();
    }
    const input = { actor, secret, code: code(), currentPassword: PASSWORD };
    expect(await confirmTotpEnrolment(auth, input)).not.toBeNull();
  });

  test('a sign-in stays recent for a quarter of an hour, and a rotation makes none', async () => {
    const world = await factorWorld(() => true);
    const { auth, clock, enter } = world;
    const first = await enter(HOME);
    clock.advance(RECENT_SIGN_IN_MS - 1);
    const rotated = await rotateSession(auth.sessions, first.session);
    const actor = { ...first.actor, sessionId: rotated.session.id };
    clock.advance(1);
    expect((await caught(adding(world, { actor })))?.code).toBe('X_MFA_REQUIRED');

    // Held back by the rule, straight from the sign-in to the page that adds one: nothing more is asked.
    const again = await enter(HOME);
    clock.advance(RECENT_SIGN_IN_MS - 1);
    expect(await adding(world, again)()).not.toBeNull();
  });

  test.each(['link', 'provider', 'passkey'] as const)(
    'nobody has a password to give: signing in again by %s is enough',
    async (door) => {
      const world = await factorWorld();
      const { adapter, clock, id } = world;
      await adapter.updateUser(id, { passwordHash: null });
      const signIn = async () => await (await doorsOf(world))[door]();
      const old = await signIn();
      clock.advance(RECENT_SIGN_IN_MS + 1);
      for (const tried of [undefined, 'a-password-they-made-up']) {
        const refused = await caught(adding(world, old, tried));
        expect(refused?.code).toBe('X_MFA_REQUIRED');
        // Nothing to type: the page sends them to sign in.
        expect(refused?.meta).toEqual({ field: null });
        expect(refused?.callerFix).not.toContain('password');
      }
      expect(await adding(world, await signIn())()).not.toBeNull();
    },
  );

  test('where one is set its code is what counts, however old or new the session', async () => {
    const world = await factorWorld();
    const { auth, clock, enter, phone, confirm } = world;
    const mine = phone();
    const { recoveryCodes } = unwrap(await confirm((await enter(HOME)).actor, mine));
    const challenge = String((await caught(() => enter(HOME)))?.meta?.['challenge']);
    const fresh = await completeMfa(auth, challenge, recoveryCodes[0] ?? '');
    const refused = await caught(adding(world, fresh, PASSWORD));
    expect(refused?.meta).toEqual({ field: 'currentCode' });
    clock.advance(RECENT_SIGN_IN_MS + 60_000);
    expect(await confirm(fresh.actor, phone(), mine.code())).not.toBeNull();
  });
});
