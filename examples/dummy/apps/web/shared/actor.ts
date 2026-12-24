/**
 * Who the request is acting as, in the shape `app/` renders: the member row, their org, and the
 * request clock.
 *
 * Core's `Actor` is the framework's half — id, roles, scopes, tenant — and it stays that way: a
 * framework that knew what an "org name" is would be a framework with a schema. This is the app's
 * half, and it rides on that SAME actor as declared FACTS, resolved once at the request boundary,
 * which is what makes it readable synchronously by a streamed shell that must not await anything.
 *
 * It was a `ctx.session` service until 2026-08, and that was a second answer to "who is calling":
 * every policy rule in this app is handed an `Actor` and nothing else (`memberOf` in
 * `@postly/core`), so a second identity on the context is one no rule can read — and nothing ever
 * registered the service, so every `app/` render was a `TypeError` on `undefined.actor()`.
 */

import { NotAMember } from '@postly/core';
import type { MemberId, OrgId, PlanCode } from '@postly/domain';
import { memberId, orgId } from '@postly/domain';
import { type Actor, actorFact, type Ctx, useContext, userActor } from '@ultimat3/core';
import { actorHas, type KnownPermission } from '@ultimat3/policy';
import type { MemberView, OrgView, SeatedMember } from '../app/orgs/entity';
import { ActorUnresolved } from './errors';

/**
 * Postly's authz facts, declared once on core's extension seam. They are the two rows every `app/`
 * page draws; the id, the tenant and the role stay on the actor itself, where `memberOf()` reads
 * them. Optional per key by construction — `actorFact()` answers `undefined` for an actor nobody
 * resolved, which is what makes `ActorUnresolved` a decision instead of a guess.
 */
declare module '@ultimat3/core' {
  interface ActorFacts {
    readonly member: MemberView;
    readonly org: OrgView;
  }
}

export interface AppActor {
  readonly id: MemberId;
  readonly orgId: OrgId;
  readonly org: OrgView;
  readonly member: MemberView;
  /** The request clock, so a render never reads the wall clock and never re-reads it twice. */
  readonly now: Date;
}

/**
 * The one constructor for a signed-in Postly actor — the request boundary in production, and any
 * fixture that needs one. A hand-built object literal would be a second answer to what carries the
 * member row, and the first thing to drift when a fact is added.
 *
 * `id` is the ACCOUNT that holds the seat, as `@ultimat3/auth` means it: signing out ends what this
 * id owns, a browser's push device among it. The seat is the `memberId` fact `memberOf()` reads.
 * A seat nobody has claimed acts as nobody.
 *
 * `roles: [member.role]` and not a bare role field: `@ultimat3/policy` expands `actor.roles` into
 * the permission set, so the membership column IS the grant with no mapping table in between.
 */
export const postlyActor = (init: {
  readonly member: SeatedMember;
  readonly org: OrgView;
}): Actor => {
  if (init.member.userId === null) throw new NotAMember(init.member.id);
  return userActor({
    id: init.member.userId,
    orgId: init.member.orgId,
    roles: [init.member.role],
    // The member's SAVED locale and zone. `@ultimat3/http`'s auth stage re-resolves the request's
    // `ctx.locale` / `ctx.tz` with them as the `user` rung, so bruno (es, Europe/Madrid) on an
    // English browser reads his own language and clock, and a language cookie still wins.
    locale: init.member.locale,
    tz: init.member.tz,
    facts: { memberId: init.member.id, member: init.member, org: init.org },
  });
};

/**
 * The acting org's plan, off the facts the request boundary resolved — what a per-call `rateLimit`
 * or `meter` limit reads. `free`, the floor, when nothing resolved an org (a job run's worker
 * identity, an anonymous caller): an unknown plan is held to the smallest allowance, never none.
 */
export const planOf = (ctx: Pick<Ctx, 'actor'>): PlanCode =>
  actorFact(ctx.actor, 'org')?.planCode ?? 'free';

/** The app half of the acting member. `X_ACTOR_UNRESOLVED` when nothing resolved it. */
export const useActor = (): AppActor => {
  const ctx = useContext();
  const member = actorFact(ctx.actor, 'member');
  const org = actorFact(ctx.actor, 'org');
  if (member === undefined || org === undefined) throw new ActorUnresolved();
  return {
    id: memberId(member.id),
    orgId: orgId(member.orgId),
    org,
    member,
    now: ctx.now(),
  };
};

/**
 * Advisory client-side gate: does this actor hold the permission at all? Deliberately NOT the
 * row-level answer — `postPublish` decides on the post's authorship, and the browser does not
 * have that row. The server re-decides with it on every call, so the worst this can do is offer
 * a button the action then refuses; hiding it for someone who holds nothing is the whole point.
 */
export const useCan = (permission: KnownPermission): boolean =>
  actorHas(useContext().actor, permission);
