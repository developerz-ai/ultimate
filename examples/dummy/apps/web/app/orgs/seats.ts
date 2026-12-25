/**
 * How a person comes to hold a seat in an org, and how they leave it. The link is
 * `defineMemberInvite`'s; the seat is a `members` row, and `userId` says whose it is.
 *
 * Every write here holds the person's address in that org first (`holdAddress`), in one
 * transaction with the link and the session: an invite accepted while it is withdrawn is either
 * accepted and then removed, or refused, and never half of each.
 */

import { assertSeatsAvailable, type Actor as Member, mayGrant, mayUnseat } from '@postly/core';
import { type Member as MemberRow, transaction } from '@postly/db';
import { type MemberId, memberId, type OrgId } from '@postly/domain';
import {
  type Auth,
  type IssuedSession,
  normaliseEmail,
  revokeUserSessions,
  type UpdatePrivilegesResult,
  updatePrivileges,
} from '@ultimat3/auth';
import { isUltimateError, serviceActor, withChildContext } from '@ultimat3/core';
import type { InviteInput } from './entity';
import { AlreadyAMember, InviteRefused, MemberElsewhere, OrgNotFound, SeatKept } from './errors';
import { memberInvite } from './invite-token';
import { insertMember, memberById, memberCount, orgById, sessionMember } from './repo';
import { claimSeat, holdAddress, holdSeatCount, seatAt, updateSeat } from './repo-seats';

/**
 * Asks for a seat, or asks again: a second invite to an address nobody claimed is the same row, and
 * mails a new link that ends the first. Somebody who left comes back to their own row, and so to
 * their own posts. The seats are counted before a row is written: a plan limit is a promise.
 */
export const inviteSeat = (acting: Member, input: InviteInput): Promise<MemberRow> =>
  transaction(async () => {
    const { orgId } = acting;
    const email = normaliseEmail(input.email);
    await holdSeatCount(orgId);
    await holdAddress(orgId, email);
    const seat = await seatAt(orgId, email);
    if (seat !== null && seat.userId !== null) throw new AlreadyAMember(email);
    // Asking again writes the role again: an owner's open invite is no admin's to lower.
    if (seat?.active === true && !mayGrant(acting, seat.role)) throw new SeatKept();

    if (seat?.active !== true) {
      const org = await orgById(orgId);
      if (org === null) throw new OrgNotFound({ orgId });
      assertSeatsAvailable(org.planCode, await memberCount(orgId));
    }
    const { role, tz, locale } = input;
    if (seat !== null) {
      return updateSeat(orgId, memberId(seat.id), {
        active: true,
        role,
        ...(tz === undefined ? {} : { tz }),
        ...(locale === undefined ? {} : { locale }),
      });
    }
    // The inviter's zone and language, until the person says otherwise in their settings.
    const inviter = await memberById(orgId, acting.memberId);
    return insertMember({
      orgId,
      userId: null,
      email,
      name: email.split('@')[0] ?? email,
      role,
      tz: tz ?? inviter?.tz ?? 'UTC',
      locale: locale ?? inviter?.locale ?? 'en',
    });
  });

export interface JoinInput {
  readonly orgId: OrgId;
  readonly token: string;
  /** The signed-in account. The link is good for the account at the address it was mailed to. */
  readonly userId: string;
  readonly session: IssuedSession['session'];
}

/**
 * The account takes the seat it was invited to: the link is spent, the session is rotated and the
 * row is claimed, together. `null` when it holds a seat in this org already: nothing to do. An
 * account in another org is refused and moved nowhere.
 */
export const joinOrg = (auth: Auth, input: JoinInput): Promise<UpdatePrivilegesResult | null> =>
  transaction(async () => {
    const { orgId, userId, session } = input;
    const user = await auth.adapter.findUserById(userId);
    const email = normaliseEmail(user?.email ?? '');
    // Nobody's request acts in this org yet, so the two statements on its rows name it.
    const inOrg = <T>(work: () => Promise<T>): Promise<T> =>
      withChildContext({ actor: serviceActor({ id: 'invite', orgId }) }, work);

    await inOrg(() => holdAddress(orgId, email));
    const held = await sessionMember(userId);
    if (held !== null) {
      if (held.org.id !== orgId) throw new MemberElsewhere(held.org.name);
      // The first half of a double click ended this session while the second waited for the lock:
      // back to the page, which reads the session the browser holds by then.
      if ((await auth.adapter.getSession(session.id)) === null) throw new InviteRefused();
      return null;
    }
    // `members` says who is where. An `x_users.org_id` with no seat behind it is what a row deleted
    // in the admin dashboard leaves, and it would refuse this person every other org for good.
    if (user !== null && user.orgId !== null && user.orgId !== orgId) {
      await updatePrivileges(auth, userId, { orgId: null });
    }
    const joined = await memberInvite.accept(auth, input).catch((error: unknown) => {
      const refused = isUltimateError(error) && error.code === 'X_UNAUTHENTICATED';
      throw refused ? new InviteRefused() : error;
    });
    if (!(await inOrg(() => claimSeat(orgId, email, userId)))) throw new InviteRefused();
    return joined;
  });

export interface LeaveResult {
  readonly member: MemberRow;
  /** `false` when only an invite was withdrawn: nobody had joined. */
  readonly memberRemoved: boolean;
}

/**
 * Withdraws an invite, or removes the person who accepted it, and frees the seat. Their link is
 * dead and every session of theirs ends; their posts stay the org's. `mayUnseat` says whose.
 */
export const leaveOrg = (auth: Auth, acting: Member, id: MemberId): Promise<LeaveResult> =>
  transaction(async () => {
    const { orgId } = acting;
    const named = await memberById(orgId, id);
    if (named === null) throw new OrgNotFound({ orgId, memberId: id });
    await holdAddress(orgId, normaliseEmail(named.email));
    // Read again under the lock: the person may have accepted while this waited for it.
    const seat = (await memberById(orgId, id)) ?? named;
    if (!mayUnseat(acting, { ...seat, joined: seat.userId !== null })) throw new SeatKept();
    const reason = `removed from the org by member ${acting.memberId}`;
    const { memberRemoved } = await memberInvite.revoke(auth, { orgId, email: seat.email, reason });
    // `revoke` ends the sessions of somebody an invite let in. A seat got any other way ends here.
    if (seat.userId !== null && !memberRemoved) {
      await revokeUserSessions(auth, seat.userId, reason);
    }
    const member = await updateSeat(orgId, id, { active: false, userId: null });
    return { member, memberRemoved: seat.userId !== null };
  });
