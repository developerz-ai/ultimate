/**
 * contract — the org commands that WRITE, and the two statements behind them that had never run.
 *
 * `upgradePlan` is the only path in Postly that moves money and the only one that moves a plan,
 * and until 2026-08-24 nothing exercised it: `ctx.orgs.upgrade()` called `ctx.billing.charge(...)`
 * against a service nothing declares and nothing registers, and `setPlan` chained
 * `.where({ id }).update({ planCode }).returning()` onto a `ReadBuilder` that has neither method.
 * Two `TypeError`s in one call, under a green suite, on the action the admin dashboard exposes and
 * `mcp: { expose: true }` hands to an agent. Both are gone; these are the tests that would have
 * caught them.
 *
 * Registration happens in `scripts/test-setup.ts`, the preload — this file does not import `api/`.
 */

import { orgId, priceOf, seatLimit } from '@postly/domain';
import { contractTest, expect, test } from '@ultimat3/testing';
import { inviteMember } from './actions/invite-member';
import { revokeInvite } from './actions/revoke-invite';
import { upgradePlan } from './actions/upgrade-plan';
import { orgById } from './repo';

test('upgradePlan moves the plan and answers a receipt in the org’s own currency', async ({
  seed,
  actorFor,
}) => {
  // Tinta is on `free` in EUR, and Mara owns it — `org:administer` is owner-only, so the seat
  // holder who can run this is the one the seed makes an owner.
  const { org, owner } = await seed('dev').pick({ org: 'org:tinta', owner: 'member:mara' });

  const receipt = await upgradePlan.as(actorFor(owner), { orgId: org.id, plan: 'team' });

  expect(receipt.org.planCode).toBe('team');
  expect(receipt.org.seats).toBe(seatLimit('team'));
  // The catalog row, never a conversion: Postly prices each plan in each currency and never
  // crosses between them.
  expect(receipt.nextPeriod).toEqual(priceOf('team', 'EUR'));
  expect(receipt.charge.currency).toBe('EUR');
  // Prorated by the days left in the period, so it is never more than a full period …
  expect(receipt.charge.minor).toBeLessThanOrEqual(priceOf('team', 'EUR').minor);
  // … and never negative: `free` credits nothing back, so the charge is what is owed.
  expect(receipt.charge.minor).toBeGreaterThanOrEqual(0);
  expect(receipt.credit.minor).toBe(0);

  // The receipt is the row `setPlan` wrote, so this second read is what proves the statement
  // reached the store rather than the response being assembled from the input.
  expect((await orgById(orgId(receipt.org.id)))?.planCode).toBe('team');
});

test('upgradePlan refuses an org admin — the contract is the owner’s, not the roster’s', async ({
  seed,
  actorFor,
}) => {
  const { org, admin } = await seed('dev').pick({ org: 'org:tinta', admin: 'member:noa' });

  await expect(
    upgradePlan.as(actorFor(admin), { orgId: org.id, plan: 'team' }),
  ).rejects.toBeUltimateError('X_FORBIDDEN');

  // And nothing moved. A denial that still wrote would be the worse half of the same bug.
  expect((await orgById(orgId(org.id)))?.planCode).toBe('free');
});

contractTest('upgradePlan passes the contract an action owes', async ({ seed, actorFor }) => {
  // The four generated assertions, the last one running the handler as the owner on 16 generated
  // plans — every plan code, the current one included, against one org. On Postgres each run rolls
  // back; this suite's memory store keeps them, and the next test's `seed()` starts it over.
  const { org, owner } = await seed('dev').pick({ org: 'org:tinta', owner: 'member:mara' });
  const exercise = {
    actor: actorFor(owner),
    input: (drawn: unknown) => ({ ...(drawn as object), orgId: org.id }),
  };
  for (const contract of upgradePlan.contract({ exercise })) await contract.run();
});

test('an admin invites anybody but an owner; a reader invites and removes nobody', async ({
  seed,
  actorFor,
  runJobs: _queue,
}) => {
  const { org, admin } = await seed('dev').pick({ org: 'org:tinta', admin: 'member:noa' });
  const ask = { orgId: org.id, email: 'second@postly.example' };
  // Once an invite can be accepted, an admin who could mail themselves an owner's seat is an owner.
  await expect(
    inviteMember.as(actorFor(admin), { ...ask, role: 'owner' }),
  ).rejects.toBeUltimateError('X_FORBIDDEN');
  const invited = await inviteMember.as(actorFor(admin), { ...ask, role: 'admin' });
  expect(invited).toMatchObject({ role: 'admin' });

  const reader = actorFor({ ...admin, role: 'reader' });
  await expect(inviteMember.as(reader, { ...ask, role: 'reader' })).rejects.toBeUltimateError(
    'X_FORBIDDEN',
  );
  await expect(
    revokeInvite.as(reader, { orgId: org.id, memberId: invited.id }),
  ).rejects.toBeUltimateError('X_FORBIDDEN');
  expect(await revokeInvite.as(actorFor(admin), { orgId: org.id, memberId: invited.id })).toEqual({
    memberId: invited.id,
    memberRemoved: false,
  });
});
