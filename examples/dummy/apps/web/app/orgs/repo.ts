/** Every SQL statement the orgs feature runs. No rules, no formatting, no HTTP. */

import { db, type Member, type Org } from '@postly/db';
import type {
  AppLocale,
  AppTheme,
  AppZone,
  MemberId,
  MemberRole,
  OrgId,
  PlanCode,
} from '@postly/domain';
import { orgId as toOrgId } from '@postly/domain';
import { serviceActor, withChildContext } from '@ultimat3/core';
import { CROSS_TENANT_SCOPE, crossTenant } from '@ultimat3/entity';

/**
 * The org as STORED, which is not `OrgView`: `seats` and `seatsUsed` are derived — one from the
 * plan catalog, one from a second statement — and a repo that claimed to return them was claiming
 * to return two columns no `orgs` row has. `service.ts` is where the two are added, and it already
 * did; only the type here disagreed.
 */
export const orgById = (orgId: OrgId): Promise<Org | null> => db.orgs.where({ id: orgId }).one();

/** The seats an org fills: everyone who joined and every invite still open. Who left fills none. */
export const memberCount = (orgId: OrgId): Promise<number> =>
  db.members.where({ orgId, active: true }).count();

export const memberById = (orgId: OrgId, id: MemberId): Promise<Member | null> =>
  db.members.where({ orgId, id }).one();

export const insertMember = (row: {
  orgId: OrgId;
  userId: string | null;
  email: string;
  name: string;
  role: MemberRole;
  tz: AppZone;
  locale: AppLocale;
  // `insert` RESOLVES with the stored row — there is no `.returning()` anywhere on this layer.
  // `db.members.insert(row).returning()` was a `TypeError` on the first invite this app ever ran.
}): Promise<Member> => db.members.insert(row);

/**
 * `update(id, patch)` resolves with the stored row, so there is nothing to chain onto it, and the
 * tenant rides in the OPTIONS (`{ orgId }`) rather than in a `where` — `posts/repo.ts` has written
 * it that way all along. It was `db.orgs.where({ id }).update({ planCode }).returning()`: a
 * `ReadBuilder` has no `update`, and nothing in `@ultimat3/entity` has a `returning` at all, so
 * this line and `updatePreferences` below it were both a `TypeError` on their first call.
 * `orgs` carries no tenant column — it IS the tenant — so this one names no org option.
 */
export const setPlan = (orgId: OrgId, planCode: PlanCode): Promise<Org> =>
  db.orgs.update(orgId, { planCode });

export const updatePreferences = (
  orgId: OrgId,
  memberId: MemberId,
  values: {
    tz?: AppZone;
    locale?: AppLocale;
    theme?: AppTheme;
    digestOptIn?: boolean;
    phone?: string | null | undefined;
  },
): Promise<Member> => db.members.update(memberId, values, { orgId });

/**
 * A member list has no bound anything enforces — a plan's seats are a price, never a refusal — so
 * these reads take EVERY row, a batch at a time. `.all()` answered the first 50 and dropped the
 * rest: the 51st owner was never texted and the 51st reader never mailed.
 */
const MEMBER_BATCH = 500;

const everyRow = async (batches: AsyncIterable<readonly Member[]>): Promise<readonly Member[]> => {
  const rows: Member[] = [];
  for await (const batch of batches) rows.push(...batch);
  return rows;
};

/**
 * The org's owners who hold their seat and gave a phone: who a quota alert is texted to. Somebody
 * asked back has the phone they left with and has accepted nothing. `(orgId, role)` is indexed.
 */
export const textableOwners = async (orgId: OrgId): Promise<readonly Member[]> =>
  (
    await everyRow(
      db.members
        .where({ orgId, role: 'owner' })
        .andWhere('userId', 'is-not-null', null)
        .orderBy('id')
        .inBatches(MEMBER_BATCH),
    )
  ).filter((member) => member.phone !== null);

/**
 * Everyone who asked for mail and holds their seat: an address that was only invited has accepted
 * nothing, and is mailed nothing the org writes.
 */
export const digestRecipients = (orgId: OrgId): Promise<readonly Member[]> =>
  everyRow(
    db.members
      .where({ orgId, digestOptIn: true })
      .andWhere('userId', 'is-not-null', null)
      .orderBy('id')
      .inBatches(MEMBER_BATCH),
  );

/**
 * Who this read is, and it is not the worker: a job's actor carries the org its `tenant` declared,
 * and the digest fan-out declares none. `crossTenant` refuses an actor that cannot prove
 * `tenancy:cross`, so the sweep names itself — which is what puts an identity on the one read in
 * Postly that crosses orgs instead of leaving it ambient.
 */
const digestSweeper = serviceActor({ id: 'digest-fanout', scopes: [CROSS_TENANT_SCOPE] });

/**
 * The scheduler's view: every opted-in member in every org, ordered for deterministic batching.
 *
 * One of the two reads in this app that span tenants (`sessionMember` below is the other), and the
 * scope is written here rather than in
 * `sendDigest` because the argument belongs on the read it defends. `members` is tenant-scoped, so
 * without it this is `X_TENANCY_ACTOR_ORG_REQUIRED` — the fan-out has no single org by definition.
 * `withChildContext` and not a context of its own: the run's `requestId` and trace carry through,
 * which is what makes a cross-tenant read auditable back to the digest that asked for it.
 */
export const allDigestRecipients = (): Promise<readonly Member[]> =>
  withChildContext({ actor: digestSweeper }, () =>
    crossTenant(
      'the nightly digest schedules one delivery per (org, zone), so its recipient read spans every org',
      // One `orderBy` per key: the second argument is the DIRECTION, so `orderBy('orgId', 'id')`
      // asked for `order by orgId id`, which is not a sort and is not the total order this sweep's
      // batching depends on.
      () =>
        everyRow(
          db.members
            .where({ digestOptIn: true })
            .andWhere('userId', 'is-not-null', null)
            .orderBy('orgId')
            .orderBy('id')
            .inBatches(MEMBER_BATCH),
        ),
    ),
  );

/** Who resolves a session: the request has no tenant until this read says which org it is in. */
const sessionResolver = serviceActor({ id: 'session-resolver', scopes: [CROSS_TENANT_SCOPE] });

/** The rows a signed-in member is drawn from: theirs, their org's, and how many seats it fills. */
export interface SessionMember {
  readonly member: Member;
  readonly org: Org;
  readonly seatsUsed: number;
}

/**
 * The member an account holds the seat of, by `members.userId` and nothing else. Read before the
 * request knows its org, which is the second and last read in Postly that spans tenants: the
 * session names an account, and only the seat names the org. Three statements, each by key; `null`
 * for an account no org has seated.
 */
export const sessionMember = (userId: string): Promise<SessionMember | null> =>
  withChildContext({ actor: sessionResolver }, () =>
    crossTenant('a session names an account before the request knows its org', async () => {
      const member = await db.members.where({ userId }).one();
      if (member === null) return null;
      const org = await orgById(toOrgId(member.orgId));
      if (org === null) return null;
      return { member, org, seatsUsed: await memberCount(toOrgId(member.orgId)) };
    }),
  );
