/**
 * When to deliver a member's digest. The promise is "09:00, where you are" — so the only correct
 * input is an IANA zone, and the only correct unit of *timing* is a member. The unit of WORK is
 * one step coarser: members of one org who share a zone share an instant and a post window, and
 * `scheduleByOrgAndZone` is where that pair becomes one group.
 */

import { DIGEST_LOCAL_HOUR } from '@postly/domain';
import {
  addPlainDays,
  fromZoned,
  instant,
  type PlainDate,
  plainDateIn,
  plainDateParts,
} from '@ultimat3/time';

/** The calendar date it is for this member right now. Used verbatim in digest idempotency keys. */
export const localDateIn = (at: Date, zone: string): PlainDate => plainDateIn(instant(at), zone);

/** `hour:00` on `day`, on the wall clock of `zone`. */
const slotOn = (day: PlainDate, zone: string, hour: number): Date =>
  fromZoned({ ...plainDateParts(day), hour, minute: 0, second: 0 }, zone);

/**
 * The next instant at which the member's wall clock reads `hour:00`, strictly after `after`.
 * Strictly, so a retried scheduler tick lands on the same slot instead of scheduling a second
 * send for today.
 *
 * The day moves on the CALENDAR, never by 86_400_000 ms, which drifts an hour twice a year and only
 * for some users. DST edges are @ultimat3/time's problem: `fromZoned` resolves a local time that
 * does not exist (spring-forward gap) to the first instant after the gap, and an ambiguous one
 * (autumn overlap) to the earlier of the two.
 */
export const nextDigestAt = (after: Date, zone: string, hour: number = DIGEST_LOCAL_HOUR): Date => {
  const today = localDateIn(after, zone);
  const candidate = slotOn(today, zone, hour);
  return candidate.getTime() > after.getTime()
    ? candidate
    : slotOn(addPlainDays(today, 1), zone, hour);
};

/**
 * The slot one local day BEFORE `slot` — a digest's window opens at the previous digest and
 * closes at this one, so no post is in two digests and none is in neither.
 *
 * `slot - 86_400_000` is the bug this exists to refuse: consecutive slots are 23 hours apart on
 * spring-forward and 25 on autumn-back, so a fixed day of milliseconds reaches an hour PAST the
 * previous slot in March (those posts ship twice) and stops an hour SHORT of it in October (those
 * ship to nobody).
 */
export const previousDigestAt = (
  slot: Date,
  zone: string,
  hour: number = DIGEST_LOCAL_HOUR,
): Date => slotOn(addPlainDays(localDateIn(slot, zone), -1), zone, hour);

/**
 * One digest: the members of one org who share one zone, and the instant their clock reads 09:00.
 *
 * `zone` and `orgId` are the MEMBER's own — `T['tz']`, not `string`. A group is built by copying
 * those two fields off a row, so widening them here threw away what the row already knew: the
 * scheduler enqueues `zone: group.zone` into a payload whose schema is `SUPPORTED_ZONES`, and a
 * `string` is not one of eight literals.
 */
export interface DigestSlot<T extends DigestMember> {
  readonly orgId: T['orgId'];
  readonly zone: T['tz'];
  readonly at: Date;
  readonly members: readonly T[];
}

/** The two columns a digest groups by. Structural, so `@postly/core` imports no row type. */
export interface DigestMember {
  readonly tz: string;
  readonly orgId: string;
}

/** Neither half can contain a NUL, so no pair of values can collide on the joined key. */
const slotKey = (orgId: string, zone: string): string => `${orgId}\u0000${zone}`;

/**
 * Group members by (org, zone) so the digest enqueues one delivery per group rather than one per
 * member — which is what lets that delivery read its org's post window once instead of once per
 * reader. The zone half is not an optimisation: the window is org-scoped and its bound is the
 * group's own `at`, so two zones inside one org are two different windows and two different mails.
 *
 * `nextDigestAt` still runs once per ZONE, not once per group: 500 members in Madrid share one
 * calculation whether they sit in one org or fifty. Order follows `members`, so a caller that
 * reads its rows in a stable order gets stable group names to key durable steps on.
 */
export const scheduleByOrgAndZone = <T extends DigestMember>(
  members: readonly T[],
  after: Date,
): readonly DigestSlot<T>[] => {
  const slots = new Map<string, Date>();
  const grouped = new Map<string, { orgId: T['orgId']; zone: T['tz']; at: Date; members: T[] }>();

  for (const member of members) {
    const bucket = grouped.get(slotKey(member.orgId, member.tz));
    if (bucket) {
      bucket.members.push(member);
      continue;
    }
    let at = slots.get(member.tz);
    if (at === undefined) {
      at = nextDigestAt(after, member.tz);
      slots.set(member.tz, at);
    }
    grouped.set(slotKey(member.orgId, member.tz), {
      orgId: member.orgId,
      zone: member.tz,
      at,
      members: [member],
    });
  }
  return [...grouped.values()];
};
