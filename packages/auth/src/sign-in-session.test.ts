// A sign-in under way while the owner adds or replaces an authenticator, with no `mfa.requiredFor` set: the
// account was read as it was, the session is written after the last sweep. It must not stand, whichever way
// it came in: it was opened with less than the account now asks for.

import { describe, expect, test } from 'bun:test';
import { authenticate, type LoginResult } from './auth';
import { caught, FAST_PARAMS, PASSWORD } from './auth-fixture';
import { completeMfa } from './mfa-challenge';
import { hashPassword } from './password';
import { disableUser } from './revocation';
import { AWAY, beforeNextSession, doorsOf, factorWorld, HOME } from './second-factor-fixture';

const unwrap = <T>(value: T | null): T => value ?? expect.unreachable('the code was the right one');
const DOORS = ['password', 'link', 'provider', 'passkey'] as const;

describe('a sign-in under way while the owner enrols, and no rule names them', () => {
  test.each(DOORS)('by %s: asked for the code, and no session is left', async (door) => {
    const world = await factorWorld();
    const { auth, adapter, id, enter, phone, confirm } = world;
    const doors = await doorsOf(world);
    const owner = await enter(HOME);
    let kept: LoginResult | null = null;
    beforeNextSession(world, async () => {
      kept = await confirm(owner.actor, phone());
    });
    expect((await caught(doors[door]))?.code).toBe('X_MFA_REQUIRED');
    const { session, token } = unwrap(kept as LoginResult | null);
    expect((await adapter.listSessions(id)).map((one) => one.id)).toEqual([session.id]);
    expect((await authenticate(auth, token)).roles).toEqual(['owner']);
  });

  test('the challenge it is answered with finishes it, for whoever holds the phone', async () => {
    const world = await factorWorld();
    const owner = await world.enter(HOME);
    const mine = world.phone();
    beforeNextSession(world, () => world.confirm(owner.actor, mine));
    const refused = await caught(() => world.enter(HOME));
    world.clock.advance(30_000);
    const challenge = String(refused?.meta?.['challenge']);
    const { session } = await completeMfa(world.auth, challenge, mine.code());
    expect(session.mfaSatisfied).toBe(true);
  });

  test('and it finishes where another sign-in stored a stronger hash of the password too', async () => {
    const world = await factorWorld();
    const owner = await world.enter(HOME);
    const mine = world.phone();
    beforeNextSession(world, async () => {
      const passwordHash = await hashPassword(PASSWORD, FAST_PARAMS);
      await world.adapter.updateUser(world.id, { passwordHash });
      await world.confirm(owner.actor, mine);
    });
    const refused = await caught(() => world.enter(AWAY));
    expect(refused?.code).toBe('X_MFA_REQUIRED');
    world.clock.advance(30_000);
    const challenge = String(refused?.meta?.['challenge']);
    expect((await completeMfa(world.auth, challenge, mine.code())).actor.id).toBe(world.id);
  });

  test('somebody who repeats login() all the while is left with nothing', async () => {
    for (let trial = 0; trial < 12; trial += 1) {
      const { auth, adapter, id, enter, phone, confirm } = await factorWorld();
      const owner = await enter(HOME);
      const lifted: LoginResult[] = [];
      const first = Promise.withResolvers<void>();
      let on = true;
      const loops = [0, 1, 2].map(async () => {
        while (on) {
          const got = await enter(AWAY).catch(() => null);
          if (got !== null) lifted.push(got);
          first.resolve();
        }
      });
      let session: LoginResult['session'];
      try {
        await first.promise;
        ({ session } = unwrap(await confirm(owner.actor, phone())));
      } finally {
        on = false;
        await Promise.all(loops);
      }
      expect((await adapter.listSessions(id)).map((one) => one.id)).toEqual([session.id]);
      for (const { actor, token } of lifted) {
        expect((await caught(() => authenticate(auth, token)))?.code).toBe('X_UNAUTHENTICATED');
        expect((await caught(() => confirm(actor, phone())))?.code).toBe('X_UNAUTHENTICATED');
      }
    }
  }, 60_000);

  test.each(DOORS)(
    'by %s, while the account is disabled: nothing is left to wake up later',
    async (door) => {
      const world = await factorWorld();
      const { auth, adapter, id } = world;
      const doors = await doorsOf(world);
      beforeNextSession(world, () => disableUser(auth, id, 'reported'));
      expect((await caught(doors[door]))?.code).toBe('X_UNAUTHENTICATED');
      // Enabled again, a session nobody ended would have been good for the rest of its thirty days.
      expect(await adapter.listSessions(id)).toEqual([]);
    },
  );

  test('with no enrolment it stands, and reads the account once more and no oftener', async () => {
    const world = await factorWorld();
    const doors = await doorsOf(world);
    const reads: string[] = [];
    for (const name of ['findUserById', 'findUserByEmail'] as const) {
      const read = world.adapter[name].bind(world.adapter);
      world.adapter[name] = async (key: string) => {
        reads.push(name);
        return await read(key);
      };
    }
    for (const door of DOORS) {
      reads.length = 0;
      const { token } = await doors[door]();
      // The first is the sign-in's own; the second comes after its session.
      expect({ door, reads: reads.length }).toEqual({ door, reads: 2 });
      expect((await authenticate(world.auth, token)).roles).toEqual(['owner']);
    }
  });
});

describe('a second leg under way while the owner replaces the authenticator', () => {
  test.each(['the old phone', 'an old recovery code'])('%s opens nothing', async (shown) => {
    const world = await factorWorld();
    const { auth, adapter, clock, id, enter, phone, confirm } = world;
    const lost = phone();
    const first = unwrap(await confirm((await enter(HOME)).actor, lost));
    clock.advance(60_000);
    const challenge = String((await caught(() => enter(AWAY)))?.meta?.['challenge']);
    const [code = '', other = ''] = first.recoveryCodes;
    let kept: LoginResult | null = null;
    beforeNextSession(world, async () => {
      // The window after this one: the code just spent below is of this one, whichever phone showed it.
      const next = phone();
      kept = await confirm(first.actor, { ...next, code: () => next.code(1) }, other);
    });
    const stolen = shown === 'the old phone' ? lost.code() : code;
    const second = await caught(() => completeMfa(auth, challenge, stolen));
    expect(second?.code).toBe('X_UNAUTHENTICATED');
    const { session } = unwrap(kept as LoginResult | null);
    expect((await adapter.listSessions(id)).map((one) => one.id)).toEqual([session.id]);
  });

  test('nor does the right code, where the authenticator was taken off meanwhile', async () => {
    const world = await factorWorld();
    const { auth, adapter, clock, id, enter, phone, confirm } = world;
    const mine = phone();
    await confirm((await enter(HOME)).actor, mine);
    clock.advance(60_000);
    const challenge = String((await caught(() => enter(HOME)))?.meta?.['challenge']);
    beforeNextSession(world, () => adapter.updateUser(id, { mfaSecret: null }));
    // What it is told a moment later too: there is no second factor to finish.
    const refused = await caught(() => completeMfa(auth, challenge, mine.code()));
    expect(refused?.code).toBe('X_UNAUTHENTICATED');
    expect(await adapter.listSessions(id)).toHaveLength(1);
  });
});
