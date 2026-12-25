/**
 * unit — the one statement in Postly that spans orgs, against the in-memory driver that shares its
 * tenancy guard with the Postgres one. `allDigestRecipients` is the digest fan-out's recipient
 * read: `members` is tenant-scoped and the fan-out has no single org, so the read is only legal
 * inside `crossTenant()` with an actor that proves `tenancy:cross`.
 */

import { expect, test } from 'bun:test';
import { db } from '@postly/db';
import { orgId as toOrgId } from '@postly/domain';
import { ctxOf, runWithContext } from '@ultimat3/core';
import { allDigestRecipients, digestRecipients, textableOwners } from './repo';

/**
 * Process-wide, like the store: `--rerun-each` evaluates this module again in the same process,
 * and a module-level counter restarted at 1 and re-inserted rows the store still held
 * (X_DB_UNIQUE_VIOLATION on the second run).
 */
const ISSUED = Symbol.for('postly.orgs.repo.test.issued');
const counters = globalThis as unknown as Record<symbol, number | undefined>;
let issued = counters[ISSUED] ?? 0;
/**
 * Distinct per call: the memory store is process-wide, so one test's rows must not answer another's.
 * Its own `-8001-` block, too: `posts/repo.test.ts` counts from the same `-8000-…001`, and when the
 * two files shared a worker its member landed in this file's first org and the per-org read saw 2.
 */
const nextId = (): string => {
  issued += 1;
  counters[ISSUED] = issued;
  return `00000000-0000-4000-8001-${String(issued).padStart(12, '0')}`;
};

/** One opted-in member in a brand-new org, and the org id it landed in. */
const anOptedInMember = async (): Promise<string> => {
  const orgId = nextId();
  await db.members.insert({
    orgId,
    userId: nextId(),
    email: `member-${issued}@postly.dev`,
    name: `Member ${issued}`,
    digestOptIn: true,
  });
  return orgId;
};

/** What the worker hands a job body: a context, and an actor with no org until `tenant` says one. */
const inAJob = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithContext(ctxOf({ role: 'worker' }), fn);

test('the fan-out reads every org, and the cross-tenant scope is what allows it', async () => {
  const first = await anOptedInMember();
  const second = await anOptedInMember();

  const recipients = await inAJob(() => allDigestRecipients());
  const orgs = new Set(recipients.map((member) => member.orgId));

  expect(orgs.has(first)).toBe(true);
  expect(orgs.has(second)).toBe(true);
});

test('the same statement outside that scope is refused, which is what makes the scope the mechanism', async () => {
  await anOptedInMember();

  // The same read `allDigestRecipients` issues, minus the `crossTenant()` around it: a `members`
  // page naming no org. A tenant-columned entity has no other escape hatch, so this is the
  // control — if it ever stops throwing, the test above stops proving anything.
  await expect(
    inAJob(() => db.members.where({ digestOptIn: true }).all()),
  ).rejects.toBeUltimateError('X_TENANCY_ACTOR_ORG_REQUIRED');
});

test('a per-org read stays per-org: the scope is on the sweep, not on the feature', async () => {
  const orgId = await anOptedInMember();
  await anOptedInMember();

  // `digestRecipients` names its org, so it needs no scope and must not have inherited one.
  const recipients = await digestRecipients(toOrgId(orgId));

  expect(recipients).toHaveLength(1);
  expect(recipients[0]?.orgId).toBe(orgId);
});

test('an org past one page of members gets every one: no silent 50-row cut', async () => {
  const orgId = nextId();
  for (let index = 0; index < 51; index += 1) {
    await db.members.insert({
      orgId,
      userId: nextId(),
      email: `reader-${issued}@postly.dev`,
      name: `Reader ${issued}`,
      digestOptIn: true,
    });
  }

  expect(await digestRecipients(toOrgId(orgId))).toHaveLength(51);
  const everyOrg = await inAJob(() => allDigestRecipients());
  expect(everyOrg.filter((member) => member.orgId === orgId)).toHaveLength(51);
});

test('a quota alert is texted to owners who hold their seat, never to one who only was invited', async () => {
  const orgId = nextId();
  const owner = (name: string, seat: { userId: string | null; active?: boolean; phone?: string }) =>
    db.members.insert({
      orgId,
      email: `${name}-${issued}@postly.dev`,
      name,
      role: 'owner',
      ...seat,
    });
  await owner('seated', { userId: nextId(), phone: '+14155550101' });
  await owner('no-phone', { userId: nextId() });
  await owner('left', { userId: null, active: false, phone: '+14155550102' });
  // Left, then asked back: `inviteSeat` reactivates the same row, phone and all, for nobody yet.
  await owner('asked-back', { userId: null, phone: '+14155550103' });

  expect((await textableOwners(toOrgId(orgId))).map((row) => row.name)).toEqual(['seated']);
});
