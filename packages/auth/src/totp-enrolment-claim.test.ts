// Two enrolments of one account at once: the first to write is the one that counts, and only it is told so.
// Somebody told "enrolled" whose phone was written over a moment later is locked out by their own success.

import { describe, expect, test } from 'bun:test';
import { type Auth, authenticate } from './auth';
import { adapterWith, caught } from './auth-fixture';
import { recoveryCodeHash, totpStep } from './mfa';
import { completeMfa } from './mfa-challenge';
import { openTotpSecret } from './mfa-secret';
import { revokeUserSessions } from './revocation';
import { AWAY, beforeFactorWrite, factorWorld, HOME } from './second-factor-fixture';
import { type ConfirmedTotpEnrolment, confirmTotpEnrolment } from './totp-enrolment';

const unwrap = <T>(value: T | null): T => value ?? expect.unreachable('the code was the right one');

async function claimWorld() {
  const world = await factorWorld();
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

  test('an adapter with no such write still looks at the row before it writes', async () => {
    const { auth, adapter, clock, enter, phone, confirm, factorNow } = await claimWorld();
    const older: Auth = {
      ...auth,
      adapter: adapterWith(adapter, { replaceSecondFactor: undefined }),
    };
    const owner = await enter(HOME);
    const [mine, theirs] = [phone(), phone()];
    const { totpReplay } = auth;
    const racing: Auth = {
      ...older,
      // The account is read by now, and nothing written.
      totpReplay: {
        claim: async (...asked) => {
          const answer = await totpReplay.claim(...asked);
          const { actor } = await enter(AWAY);
          unwrap(await confirm(actor, { ...theirs, code: () => theirs.code(1) }));
          return answer;
        },
      },
    };
    const input = { actor: owner.actor, secret: mine.secret, code: mine.code() };
    expect((await caught(() => confirmTotpEnrolment(racing, input)))?.code).toBe('X_MFA_REQUIRED');
    expect((await factorNow()).secret).toBe(theirs.secret);

    // And replaces one through the compare-and-set every adapter has: the codes go with the secret.
    clock.advance(90_000);
    const next = phone();
    const back = await caught(() => enter(HOME));
    const signedIn = await completeMfa(older, String(back?.meta?.['challenge']), theirs.code());
    const done = unwrap(
      await confirmTotpEnrolment(older, {
        actor: signedIn.actor,
        secret: next.secret,
        code: next.code(1),
        currentCode: theirs.code(1),
      }),
    );
    expect(await factorNow()).toEqual({
      secret: next.secret,
      codes: done.recoveryCodes.map(recoveryCodeHash),
    });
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
    const [spent = '', ...left] = first.recoveryCodes;
    beforeFactorWrite(adapter, signOut);
    const refused = await caught(() => confirm(first.actor, phone(), spent));
    expect(refused?.code).toBe('X_UNAUTHENTICATED');
    expect(await factorNow()).toEqual({ secret: mine.secret, codes: left.map(recoveryCodeHash) });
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
