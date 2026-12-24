// The recipe of `wiki/Entities-And-Migrations.md` ("No two ranges overlap"), run by
// `overlap-recipe.test` on the memory driver and by its `.live` twin on Postgres.

import { timestamp, uuid } from './columns';
import { type Driver, database } from './database';
import { entity } from './entity';
import { invariant } from './invariants';

export const bookings = entity('overlap_bookings', {
  columns: { id: uuid().primaryKey(), roomId: uuid(), startsAt: timestamp(), endsAt: timestamp() },
  invariants: (c) => [invariant('booking_ends_after_start', c.endsAt.atLeast(c.startsAt))],
  indexes: [{ on: ['roomId', 'startsAt'] }],
});

export const roomsOn = (driver: Driver) => {
  const db = database({ bookings }, { driver });
  const overlapping = (roomId: string, startsAt: Date, endsAt: Date) =>
    db.bookings
      .where({ roomId })
      .andWhere('startsAt', 'lt', endsAt)
      .andWhere('endsAt', 'gt', startsAt);
  const book = (roomId: string, startsAt: Date, endsAt: Date): Promise<boolean> =>
    db.bookings.lockKey(`room:${roomId}`, async (tx) => {
      if ((await overlapping(roomId, startsAt, endsAt).count()) > 0) return false;
      await db.bookings.insert({ roomId, startsAt, endsAt }, { tx });
      return true;
    });
  return { db, overlapping, book };
};

export const at = (hour: number): Date => new Date(Date.UTC(2026, 0, 1, hour));
export const ROOM = '00000000-0000-7000-8000-000000000001';
export const OTHER_ROOM = '00000000-0000-7000-8000-000000000002';

/** Against ten to twelve: `[from, to, whether they overlap]`. */
export const RANGES: readonly (readonly [number, number, boolean])[] = [
  [8, 9, false],
  [8, 10, false],
  [9, 11, true],
  [10, 12, true],
  [11, 11, true],
  [9, 13, true],
  [11, 13, true],
  [12, 13, false],
  [13, 14, false],
];

/** The table above asked of one driver, then ten callers after the same hour of another room. */
export const answersOf = async (
  driver: Driver,
): Promise<{ readonly found: typeof RANGES; readonly booked: number; readonly kept: number }> => {
  const { db, overlapping, book } = roomsOn(driver);
  await book(ROOM, at(10), at(12));
  const found: (readonly [number, number, boolean])[] = [];
  for (const [from, to] of RANGES) {
    found.push([from, to, (await overlapping(ROOM, at(from), at(to)).count()) > 0]);
  }
  const booked = await Promise.all(
    Array.from({ length: 10 }, (_, n) => book(OTHER_ROOM, at(9), at(10 + n))),
  );
  return {
    found,
    booked: booked.filter(Boolean).length,
    kept: await db.bookings.where({ roomId: OTHER_ROOM }).count(),
  };
};
