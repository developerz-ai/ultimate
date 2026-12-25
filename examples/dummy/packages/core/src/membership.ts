/**
 * The membership predicates every surface's authz is built from. One definition each — HTTP,
 * live queries, jobs, MCP tools and the admin dashboard all evaluate these exact functions.
 */

import {
  isMemberRole,
  isOrgAdmin,
  type MemberId,
  type MemberRole,
  memberId,
  type OrgId,
  orgId as toOrgId,
} from '@postly/domain';

export type Actor = {
  readonly memberId: MemberId;
  readonly orgId: OrgId;
  readonly role: MemberRole;
};

declare module '@ultimat3/core' {
  interface ActorFacts {
    /** The `members` row the actor acts as; `actor.id` is the account that holds it. */
    readonly memberId: string;
  }
}

/**
 * The subset of a framework actor these rules read. Structural on purpose: the same predicates run
 * in a test, a job and an MCP tool without any of them importing an authz type.
 */
export type ActorLike = {
  readonly id: string;
  readonly orgId?: string | null | undefined;
  readonly roles?: readonly string[] | undefined;
  readonly facts?: { readonly memberId?: string | undefined } | undefined;
};

/**
 * Project whoever is calling onto Postly's membership actor. Anyone without an org or without a
 * membership role is `null` — a policy predicate then denies on a value it can see, instead of
 * reading `undefined` off a half-built actor and deciding for the wrong reason.
 *
 * `actor.id` is the ACCOUNT, whose sessions, passkeys and devices it names. The seat it holds is the
 * `memberId` fact. An actor nobody seated, an org's key among them, stands for itself.
 */
export const memberOf = (actor: ActorLike | null | undefined): Actor | null => {
  if (actor === null || actor === undefined) return null;
  if (actor.orgId === null || actor.orgId === undefined) return null;
  const role = (actor.roles ?? []).find(isMemberRole);
  if (role === undefined) return null;
  const seat = memberId(actor.facts?.memberId ?? actor.id);
  return { memberId: seat, orgId: toOrgId(actor.orgId), role };
};

export type OwnedRecord = {
  readonly orgId: OrgId;
  readonly authorId: MemberId;
};

/** Tenancy first: a matching id in the wrong org is still a denial, never a lookup miss. */
const sameOrg = (actor: Actor, record: { readonly orgId: OrgId }): boolean =>
  actor.orgId === record.orgId;

/** Owns-or-org-admin. The rule behind `post:publish`. */
export const mayPublish = (actor: Actor, post: OwnedRecord): boolean =>
  sameOrg(actor, post) && (post.authorId === actor.memberId || isOrgAdmin(actor.role));

export const mayEdit = mayPublish;

/** Admins and owners manage the roster; authors and readers cannot invite. */
export const mayInvite = (actor: Actor, orgId: OrgId): boolean =>
  actor.orgId === orgId && isOrgAdmin(actor.role);

/** Only an owner makes another: an admin who could would invite their own second address as one. */
export const mayGrant = (actor: Actor, role: MemberRole): boolean =>
  role !== 'owner' || actor.role === 'owner';

/**
 * Whose seat may be taken away: never one's own, never a seated owner's. An invite to be an owner
 * is an owner's to withdraw while nobody has accepted it.
 */
export const mayUnseat = (
  actor: Actor,
  seat: { readonly id: string; readonly role: MemberRole; readonly joined: boolean },
): boolean =>
  seat.id !== actor.memberId &&
  (seat.role !== 'owner' || (!seat.joined && mayGrant(actor, seat.role)));

/** Billing and org settings are owner-only: an admin can run the blog, not the contract. */
export const mayAdministerOrg = (actor: Actor, orgId: OrgId): boolean =>
  actor.orgId === orgId && actor.role === 'owner';

/** Reading the org feed needs membership and nothing more. */
export const mayReadFeed = (actor: Actor, orgId: OrgId): boolean => actor.orgId === orgId;
