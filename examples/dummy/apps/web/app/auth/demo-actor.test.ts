/**
 * The dev viewer: that it resolves, that it carries the member's grants, that the cookie switches
 * it, that sign-out ends it — and that every column declared beside the derived ids still matches
 * the row `packages/db/seeds/dev.ts` writes.
 */

import { actorFact } from '@ultimat3/core';
import { seedId } from '@ultimat3/entity';
import { actorHas } from '@ultimat3/policy';
import { describe, expect, test } from '@ultimat3/testing';
import {
  DEFAULT_DEMO_MEMBER,
  DEMO_MEMBER_COOKIE,
  DEMO_MEMBER_NAMES,
  DEMO_SIGNED_OUT,
  DEMO_VIEWERS,
  demoActorFor,
  demoAuthenticate,
  demoMemberFrom,
} from './demo-actor';

describe('the cookie names the viewer', () => {
  test('an unset cookie header is the default member', () => {
    expect(demoMemberFrom(null)).toBe(DEFAULT_DEMO_MEMBER);
  });

  test('a named member wins, even beside other cookies', () => {
    expect(demoMemberFrom(`locale=es; ${DEMO_MEMBER_COOKIE}=mara; tz=UTC`)).toBe('mara');
  });

  // A typo must not un-sign-in the reader: that is the 401 this module exists to remove.
  test('a name nobody declares falls back rather than resolving nobody', () => {
    expect(demoMemberFrom(`${DEMO_MEMBER_COOKIE}=nobody`)).toBe(DEFAULT_DEMO_MEMBER);
  });
});

describe('the viewer is a Postly actor, not a literal', () => {
  test('the member and org rows ride on the actor as facts, which is what app/ renders', () => {
    const actor = demoActorFor('ada');
    expect(actor.kind).toBe('user');
    expect(actor.id).toBe(String(DEMO_VIEWERS.ada.member.userId));
    expect(actor.orgId).toBe(DEMO_VIEWERS.ada.org.id);
    expect(actorFact(actor, 'member')?.name).toBe('Ada Okonjo');
    expect(actorFact(actor, 'org')?.name).toBe('Acme Editorial');
  });

  /** `/settings` is gated on `member:self` and `/feed` on `feed:read`; both must be reachable. */
  test('the roster role expands to the grants the gated routes are declared against', () => {
    const ada = demoActorFor('ada');
    expect(actorHas(ada, 'member:self')).toBe(true);
    expect(actorHas(ada, 'feed:read')).toBe(true);
    expect(actorHas(ada, 'post:publish')).toBe(true);
  });

  test('the reader holds the read grants and none of the write ones', () => {
    const kenji = demoActorFor('kenji');
    expect(actorHas(kenji, 'member:self')).toBe(true);
    expect(actorHas(kenji, 'post:publish')).toBe(false);
    expect(actorHas(kenji, 'org:invite')).toBe(false);
  });

  test('the second viewer is the second tenant, so a cross-org read cannot pass unnoticed', () => {
    expect(demoActorFor('mara').orgId).not.toBe(demoActorFor('ada').orgId);
  });
});

describe('the cookie switch', () => {
  // Whether it is asked at all — no session cookie, `development` only — is `authenticator.ts`'s,
  // and `authenticator.test.ts` holds it.
  test('answers the member the cookie names', () => {
    expect(demoAuthenticate(`${DEMO_MEMBER_COOKIE}=mara`)?.id).toBe(
      String(DEMO_VIEWERS.mara.member.userId),
    );
  });

  test('answers nobody once the demo session was ended', () => {
    expect(demoAuthenticate(`${DEMO_MEMBER_COOKIE}=${DEMO_SIGNED_OUT}`)).toBeNull();
  });

  test("the actor carries the member's saved locale and zone — the pipeline's `user` rung", () => {
    // bruno on an English browser: `@ultimat3/http` re-resolves `ctx.locale` / `ctx.tz` from these,
    // so without them his feed rendered in English, dated on the browser's clock.
    const bruno = demoActorFor('bruno');
    expect({ locale: bruno.locale, tz: bruno.tz }).toEqual({ locale: 'es', tz: 'Europe/Madrid' });
  });
});

/**
 * The declared columns against the seed's own rows. Without this the viewer is a second copy of the
 * roster that nothing keeps in step — a name or a zone edited in the seed would render stale in dev
 * and nothing would say so.
 */
describe('every declared column is the seeded row', () => {
  test('the ids are the seed labels, derived rather than pasted', () => {
    for (const name of DEMO_MEMBER_NAMES) {
      expect(DEMO_VIEWERS[name].member.id).toBe(seedId(`member:${name}`));
      expect(DEMO_VIEWERS[name].member.userId).toBe(seedId(`user:${name}`));
    }
    expect(DEMO_VIEWERS.ada.org.id).toBe(seedId('org:acme'));
    expect(DEMO_VIEWERS.mara.org.id).toBe(seedId('org:tinta'));
  });

  test('every member column matches the row the seed writes', async ({ seed }) => {
    const rows = await seed('dev').pick({
      ada: 'member:ada',
      bruno: 'member:bruno',
      kenji: 'member:kenji',
      mara: 'member:mara',
    });
    for (const name of DEMO_MEMBER_NAMES) {
      const declared = DEMO_VIEWERS[name].member;
      const seeded = rows[name];
      expect({ ...declared, id: seeded.id }).toEqual({
        id: seeded.id,
        orgId: seeded.orgId,
        userId: seeded.userId,
        email: seeded.email,
        name: seeded.name,
        role: seeded.role,
        tz: seeded.tz,
        locale: seeded.locale,
        theme: seeded.theme,
        digestOptIn: seeded.digestOptIn,
      });
    }
  });

  test('every org column matches, and seatsUsed is the seeded roster size', async ({ seed }) => {
    const rows = await seed('dev').pick({
      acme: 'org:acme',
      tinta: 'org:tinta',
      ada: 'member:ada',
      bruno: 'member:bruno',
      kenji: 'member:kenji',
      mara: 'member:mara',
      noa: 'member:noa',
    });
    const membersIn = (orgId: unknown): number =>
      (['ada', 'bruno', 'kenji', 'mara', 'noa'] as const).filter(
        (member) => rows[member].orgId === orgId,
      ).length;

    for (const [name, org] of [
      ['acme', DEMO_VIEWERS.ada.org],
      ['tinta', DEMO_VIEWERS.mara.org],
    ] as const) {
      const seeded = rows[name];
      expect(org.slug).toBe(seeded.slug);
      expect(org.name).toBe(seeded.name);
      expect(org.planCode).toBe(seeded.planCode);
      expect(org.billingCurrency).toBe(seeded.billingCurrency);
      expect(org.seatsUsed).toBe(membersIn(seeded.id));
    }
  });
});
