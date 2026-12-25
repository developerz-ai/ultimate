// The same recipe on Postgres, ten connections asking for one hour at once. Without the key they all
// read an empty hour and all book it. Skips unless `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  generateMigration,
  type PostgresClient,
  postgresClient,
  raw,
  setDbClient,
  statementsOf,
} from '@ultimat3/db';
import { answersOf, at, bookings, RANGES, ROOM, roomsOn } from './overlap-recipe-fixture';
import { postgresDriver } from './pg-driver';
import { clearRegistry } from './registry';

const url = Bun.env['TEST_DATABASE_URL'];
const hasPostgres = typeof url === 'string' && url.length > 0;
const DROP = 'drop table if exists overlap_bookings cascade';

afterAll(() => {
  clearRegistry();
});

describe.skipIf(!hasPostgres)('live · postgres · no two ranges overlap', () => {
  let client: PostgresClient;

  beforeAll(async () => {
    client = postgresClient({ url: url ?? '', role: 'web', profile: { max: 10 } });
    setDbClient(client);
    await client.execute(raw(DROP));
    const { up } = generateMigration({ entities: [bookings.$describe()], name: 'overlap' });
    for (const statement of statementsOf(up)) await client.execute(raw(statement));
  });

  afterAll(async () => {
    setDbClient(undefined);
    await client.execute(raw(DROP));
    await client.close();
  });

  test('which ranges overlap, and one booking out of ten at once', async () => {
    expect(await answersOf(postgresDriver())).toEqual({ found: RANGES, booked: 1, kept: 1 });
  });

  test('a range the wrong way round: the app refuses it, and so does the CHECK', async () => {
    const { book } = roomsOn(postgresDriver());
    await expect(book(ROOM, at(12), at(10))).rejects.toBeUltimateError('X_INVARIANT_VIOLATED');
    await expect(
      client.execute(raw('update overlap_bookings set ends_at = starts_at - interval $$1h$$')),
    ).rejects.toThrow('booking_ends_after_start');
  });
});
