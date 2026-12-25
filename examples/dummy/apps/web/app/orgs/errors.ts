/** Errors the orgs feature can raise. */

// No default docs link for any code below: an app's code has no page on the framework's docs
// site, so `UltimateError` leaves `docs` absent (32.0.0; `errorDocsUrl(code)` is for framework
// codes alone). A declaration that has a page to point at sets `docs:` itself.

import { defineError } from '@ultimat3/core/page';

/** One 404 for the org and for a member of it: the two are read together, by the org's id. */
export const OrgNotFound = defineError<{
  readonly orgId: string;
  /** The id that was asked for, where the org is there and it is the member that is not. */
  readonly memberId?: string;
}>({
  code: 'X_ORG_NOT_FOUND',
  title: 'no such organisation',
  status: 404,
  cause: ({ orgId, memberId }) =>
    memberId === undefined
      ? `organisation ${JSON.stringify(orgId)} does not exist`
      : `organisation ${JSON.stringify(orgId)} has no member ${JSON.stringify(memberId)}`,
  fix: ({ orgId, memberId }) =>
    memberId === undefined
      ? 'sign out and back in so the session carries a live org; ' +
        'in a test, take the org from seed("dev") in scripts/test-setup.ts'
      : `orgMembers({ orgId: ${JSON.stringify(orgId)} })   // the ids it has now; if the id is your own, sign out and back in`,
});

export const AvatarKeyOutsideOrg = defineError<string>({
  code: 'X_AVATAR_KEY_OUTSIDE_ORG',
  title: 'the avatar key is not inside the org the job runs for',
  status: 422,
  cause: (key) =>
    `warmAvatar was queued with ${JSON.stringify(key)}, which is not under the org its input names, so it would decode another tenant's upload`,
  fix: 'enqueue warmAvatar with the key grantUpload answered for that org: warmAvatar.enqueue({ orgId, key: grant.key })',
});

export const AlreadyAMember = defineError<string>({
  code: 'X_ORG_ALREADY_A_MEMBER',
  title: 'the address already holds a seat in this org',
  status: 409,
  cause: (email) =>
    `${JSON.stringify(email)} is a member of this org, so there is nothing to invite`,
  fix: 'revokeInvite({ orgId, memberId })   // only to take the seat away first; to change a role, edit the row at /admin/members',
});

/** An account has one org. Moving is leaving the first, which is that org's to do. */
export const MemberElsewhere = defineError<string>({
  code: 'X_ORG_MEMBER_ELSEWHERE',
  title: 'the account is a member of another org',
  status: 409,
  cause: (org) =>
    `the signed-in account is a member of ${JSON.stringify(org)}, and an account has one org. The invite was not used`,
  fix: 'revokeInvite({ orgId, memberId })   // as an admin of the org the account is in now; the link still works after it',
});

/**
 * One answer for every invite this caller cannot accept: signed out, the link used, replaced,
 * withdrawn or too old, mailed to another address. Which one is not said to somebody who may be
 * guessing, and it is this app's code because a browser's form refused `X_UNAUTHENTICATED` leaves
 * the page (`wiki/Actions.md`) and this one lands back on it.
 */
export const InviteRefused = defineError({
  code: 'X_ORG_INVITE_REFUSED',
  title: 'the invite cannot be accepted by this caller',
  status: 409,
  cause:
    'the caller is not signed in, or the link is not live for the address of the account they are signed in to',
  fix: "inviteMember({ orgId, email, role: 'author' })   // as an admin of the org: a new link, good for the account at that address alone",
});

export const SeatKept = defineError({
  code: 'X_ORG_SEAT_KEPT',
  title: 'an owner’s seat, and your own, are not changed here',
  status: 409,
  cause:
    'the member is an owner of the org, or is the one asking, or was invited to be an owner and an admin is asking',
  fix: 'revokeInvite({ orgId, memberId })   // as an owner for an open invite to be one, else with the id of another member: orgMembers({ orgId }) lists them',
});
