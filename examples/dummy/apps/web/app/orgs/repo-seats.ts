/** The seats of one org, as statements: asked for, held, left. No rules: `seats.ts` has them. */

import { db, type Member } from '@postly/db';
import type { MemberId, OrgId } from '@postly/domain';
import type { RowUpdate } from '@ultimat3/entity';

/**
 * One address of one org, held to the end of the open transaction: an invite, its acceptance and a
 * removal of the same person run one after the other, whoever asks and on whichever pod.
 */
export const holdAddress = (orgId: OrgId, email: string): Promise<void> =>
  db.members.holdKey(`seat:${email}`, { orgId });

/**
 * How many seats an org fills, held the same way: two invites at once would each count the last
 * free seat as theirs. Taken before an address, always: nothing that holds an address asks for it.
 */
export const holdSeatCount = (orgId: OrgId): Promise<void> =>
  db.members.holdKey('seats', { orgId });

/** The row an address has in an org: the seat it holds, else the open invite, else the one it left. */
export const seatAt = async (orgId: OrgId, email: string): Promise<Member | null> => {
  // Two are enough: active rows come first, and at most one of those is an open invite.
  const rows = await db.members
    .where({ orgId, email })
    .orderBy('active', 'desc')
    .orderBy('id')
    .limit(2)
    .all();
  return rows.find((row) => row.userId !== null) ?? rows[0] ?? null;
};

export const updateSeat = (
  orgId: OrgId,
  id: MemberId,
  values: Pick<RowUpdate<Member>, 'active' | 'userId' | 'role' | 'tz' | 'locale'>,
): Promise<Member> => db.members.update(id, values, { orgId });

/** Hands the open invite at `email` to an account. `false` when the org has none any more. */
export const claimSeat = async (orgId: OrgId, email: string, userId: string): Promise<boolean> =>
  (await db.members.where({ orgId, email, userId: null, active: true }).updateAll({ userId })) > 0;

/** An invite nobody has accepted, or `null`: what `sendInvite` mails. */
export const openInvite = (orgId: OrgId, id: MemberId): Promise<Member | null> =>
  db.members.where({ orgId, id, userId: null, active: true }).one();

/** Who fills a seat, joined or invited. By id, which is a v7: oldest first, on the tenant's key. */
export const roster = (orgId: OrgId, limit: number): Promise<readonly Member[]> =>
  db.members.where({ orgId, active: true }).orderBy('id').limit(limit).all();
