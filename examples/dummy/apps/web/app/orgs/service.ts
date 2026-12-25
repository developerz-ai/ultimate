/**
 * Org and membership logic, registered as `ctx.orgs`. All the money arithmetic is delegated to
 * `@postly/core` so the same numbers come out in the web app, the admin dashboard, and an MCP
 * tool call.
 */

import {
  endOfBillingPeriod,
  type Actor as Member,
  memberOf,
  NotAMember,
  quoteUpgrade,
} from '@postly/core';
import type { Member as MemberRow } from '@postly/db';
import type { AppLocale, AppTheme, AppZone } from '@postly/domain';
import { type MemberId, type OrgId, type PlanCode, seatLimit } from '@postly/domain';
// `Actor` and not `CtxFacts['actor']`: `CtxFacts` is `ServiceFactory`'s parameter type and
// @ultimat3/core does not export it, so an app cannot name the type its own factory is
// handed. Aliased because `@postly/core` already binds `Actor` to this app's membership.
import { actorFact, type Actor as CtxActor, defineService, isAnonymous } from '@ultimat3/core';
import { assertSmsNumber } from '@ultimat3/notify';
import { daysBetween, instant } from '@ultimat3/time';
import { auth } from '../auth/login';
import { pruneAvatars, signedAvatarUrl } from './avatar';
import type {
  InviteInput,
  InviteStanding,
  MemberView,
  OrgView,
  SeatedMember,
  UpgradeReceipt,
} from './entity';
import { OrgNotFound } from './errors';
import { warmAvatar } from './jobs/warm-avatar';
import {
  allDigestRecipients,
  digestRecipients,
  memberById,
  memberCount,
  orgById,
  setPlan,
  textableOwners,
  updatePreferences,
} from './repo';
import { openInvite } from './repo-seats';
import { inviteSeat, type LeaveResult, leaveOrg } from './seats';

/**
 * Who the avatar calls act for. `memberOf` is the same projection every policy predicate starts
 * from, so the service and the rule that guards it read one definition of "a member" — and an
 * actor without one is refused here rather than reaching storage with an undefined org.
 */
const actingMember = (actor: CtxActor): Member => {
  const member = memberOf(actor);
  if (member === null) throw new NotAMember(actor.id);
  return member;
};

/**
 * `(ctx)` with NO annotation, which is `defineService`'s own documented form and not a shortcut.
 * The reasoning is `apps/web/app/posts/service.ts`'s, once, and not restated here: a factory's
 * parameter is `CtxFacts`, and annotating it `Ctx` made the factory that BUILDS `ctx.orgs` require
 * `ctx.orgs` to already exist.
 */
export const orgsService = defineService('orgs', (ctx) => ({
  async byId(orgId: OrgId): Promise<OrgView> {
    const org = await orgById(orgId);
    if (!org) throw new OrgNotFound({ orgId });
    return { ...org, seats: seatLimit(org.planCode), seatsUsed: await memberCount(orgId) };
  },

  /** Asks for a seat for an address, or asks again (`seats.ts`). */
  async invite(input: InviteInput): Promise<MemberView> {
    return inviteSeat(actingMember(ctx.actor), input);
  },

  /** An invite nobody has accepted, in a NAMED org: what `sendInvite` mails, `null` once withdrawn. */
  openInvite,

  /** Who is reading the invite to `orgId`, and whether they can accept it. */
  async inviteStanding(orgId: OrgId): Promise<InviteStanding> {
    if (isAnonymous(ctx.actor)) return { state: 'anonymous' };
    const held = actorFact(ctx.actor, 'org');
    if (held !== undefined) {
      return { state: held.id === orgId ? 'member' : 'elsewhere', org: held.name };
    }
    const user = await auth.adapter.findUserById(ctx.actor.id);
    return user === null ? { state: 'anonymous' } : { state: 'ready', email: user.email };
  },

  /** Withdraws an invite, or removes the member who accepted it. */
  async leave(id: MemberId): Promise<LeaveResult> {
    return leaveOrg(auth, actingMember(ctx.actor), id);
  },

  /**
   * Prorated in integer minor units, in the org's own currency. Nothing is formatted here — the
   * receipt travels as `{ minor, currency }` and `<Money>` renders it once, at the edge.
   *
   * The period is a calendar month in `ctx.tz`, read once: three separate `ctx.now()` calls could
   * straddle local midnight and quote a cycle the org was never on.
   */
  async upgrade(plan: PlanCode): Promise<UpgradeReceipt> {
    const member = actingMember(ctx.actor);
    const org = await this.byId(member.orgId);
    const at = instant(ctx.now());
    const periodEnd = endOfBillingPeriod(at, ctx.tz);

    const quote = quoteUpgrade({
      from: org.planCode,
      to: plan,
      currency: org.billingCurrency,
      daysRemaining: daysBetween(at, periodEnd, ctx.tz),
      daysInCycle: daysBetween(endOfBillingPeriod(at, ctx.tz, -1), periodEnd, ctx.tz),
    });

    // No charge is taken here: the receipt below is the QUOTE plus the plan move, which is every
    // part of an upgrade an app with no payment provider owns.
    const updated = await setPlan(member.orgId, plan);

    return {
      org: { ...updated, seats: seatLimit(plan), seatsUsed: org.seatsUsed },
      charge: quote.charge,
      credit: quote.credit,
      nextPeriod: quote.nextPeriod,
    };
  },

  async savePreferences(values: {
    tz?: AppZone;
    locale?: AppLocale;
    theme?: AppTheme;
    digestOptIn?: boolean;
    phone?: string | null | undefined;
  }): Promise<MemberRow> {
    const acting = actingMember(ctx.actor);
    // The rule every SMS transport applies, refused at the write rather than at the first text.
    if (typeof values.phone === 'string') assertSmsNumber(values.phone, acting.memberId);
    return updatePreferences(acting.orgId, acting.memberId, values);
  },

  /**
   * The member a background run acts FOR, and their org, re-read on every attempt — the half of an
   * `agentJob`'s `actor` an app owns (`app/posts/jobs/review-draft-later.ts`'s `reviewDraftLater`). No acting
   * member is required, because the caller is a job whose actor carries only the org it DECLARED;
   * the org is named, and the entity guard refuses a read outside the actor's own, so a request
   * cannot use this to reach another tenant. A member who left holds no seat, so `postlyActor`
   * refuses them (`X_ORG_NOT_A_MEMBER`): never trusted from the payload that queued the run.
   */
  async actingFor(orgId: OrgId, id: MemberId): Promise<{ member: SeatedMember; org: OrgView }> {
    return { member: await this.memberIn(orgId, id), org: await this.byId(orgId) };
  },

  /**
   * One member, read inside a NAMED org with no acting member required — the read every job makes,
   * because a served worker's actor is nobody and carries only the org its job DECLARED. The org
   * is the job's input, never `ctx.actor.orgId`; the entity guard refuses one that is not the
   * actor's own, so a request cannot reach another tenant through this either.
   */
  async memberIn(orgId: OrgId, id: MemberId): Promise<SeatedMember> {
    const member = await memberById(orgId, id);
    if (!member) throw new OrgNotFound({ orgId, memberId: id });
    return member;
  },

  async memberById(id: MemberId): Promise<MemberView> {
    const orgId = actingMember(ctx.actor).orgId;
    const member = await memberById(orgId, id);
    if (!member) throw new OrgNotFound({ orgId, memberId: id });
    return member;
  },

  /**
   * The acting member's own row, read from the same `members` table the digest schedules off.
   * `memberId` is the actor's, so there is no argument a caller could pass to widen it.
   */
  async me(): Promise<MemberView> {
    const { orgId, memberId } = actingMember(ctx.actor);
    const member = await memberById(orgId, memberId);
    if (!member) throw new OrgNotFound({ orgId, memberId });
    return member;
  },

  /**
   * `attachAvatar` put an avatar in place: the earlier ones go, and `warmAvatar` pays the resizes
   * once, so no reader's first render decodes the upload. Runs again on a retried attach.
   */
  async avatarAttached(): Promise<void> {
    const { orgId, memberId } = actingMember(ctx.actor);
    const key = await pruneAvatars(orgId, memberId);
    if (key !== undefined) await warmAvatar.enqueue({ orgId, key });
  },

  /** The acting member's current avatar as a short-lived signed URL, or `null` if they have none. */
  async avatarUrl(): Promise<string | null> {
    const member = actingMember(ctx.actor);
    return signedAvatarUrl(member.orgId, member.memberId);
  },

  textableOwners,
  digestRecipients,

  /** Cross-tenant on purpose, and only reachable from the scheduler's job. */
  allDigestRecipients,
}));
