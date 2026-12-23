// No row, tenant or table stops the feed, over a real slot and a real nats-server: a tenant whose id
// is a page of text, and a row its entity cannot read, each with another tenant's change behind it.
// Each was refused on every run, and live updates stopped for the whole app while WAL built up.
//
// Skips unless TEST_REPLICATION_URL (`wal_level = logical`) and TEST_NATS_URL both name a server.

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { logger } from '@ultimat3/core';
import { entity, entityForTable, text, timestamp } from '@ultimat3/entity';
import { memoryAdvisoryLock } from './advisory-lock';
import { postgresChangeFeed } from './changefeed';
import { NatsTransport } from './nats-transport';
import { PgConnection } from './pg-connection';
import { forgetUnread } from './pg-replication-row';
import { bunPgStream, parsePgUrl } from './pg-socket';
import { CHANGE_SUBJECT_ALL, changeFeedReplicator } from './replicator';
import { type ChangeEnvelope, parseEnvelope, SeqGapDetector } from './replicator-envelope';

const pgUrl = Bun.env['TEST_REPLICATION_URL'] ?? '';
const natsUrl = Bun.env['TEST_NATS_URL'] ?? '';
const TABLE = 'x_live_no_stall';
const SLOT = 'x_live_no_stall_slot';
const PUBLICATION = 'x_live_no_stall_pub';

if (entityForTable(TABLE) === undefined) {
  entity(TABLE, {
    tenant: 'orgId',
    columns: { id: text().primaryKey(), orgId: text(), endsAt: timestamp() },
  });
}

const waitFor = async (done: () => boolean, polls = 400): Promise<void> => {
  // real-clock: a real postgres and a real nats-server answer on their own time
  for (let poll = 0; poll < polls && !done(); poll += 1) await Bun.sleep(25);
};

const admin = async (): Promise<PgConnection> => {
  const target = parsePgUrl(pgUrl);
  return PgConnection.open({
    stream: await bunPgStream(target),
    user: target.user,
    password: target.password,
    database: target.database,
    applicationName: 'ultimate-live-no-stall',
  });
};

const logicalWal = async (): Promise<boolean> => {
  if (pgUrl === '' || natsUrl === '') return false;
  try {
    const connection = await admin();
    const [row] = await connection.query('SHOW wal_level');
    await connection.close();
    return row?.[0] === 'logical';
  } catch {
    return false;
  }
};

const ready = await logicalWal();

describe.skipIf(!ready)('live · a change that used to stop the feed', () => {
  let sql: PgConnection;
  const cleanups: (() => Promise<void> | void)[] = [];
  const app = `nostall-${crypto.randomUUID()}`;
  const drop = async (): Promise<void> => {
    await sql.query(`DROP PUBLICATION IF EXISTS ${PUBLICATION}`);
    await sql.query(
      `SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = '${SLOT}'`,
    );
    await sql.query(`DROP TABLE IF EXISTS ${TABLE}`);
  };
  beforeAll(async () => {
    sql = await admin();
    await drop();
    await sql.query(
      `CREATE TABLE ${TABLE} (id text PRIMARY KEY, org_id text NOT NULL, ends_at timestamptz NOT NULL)`,
    );
    await sql.query(`CREATE PUBLICATION ${PUBLICATION} FOR TABLE ${TABLE}`);
  });
  afterAll(async () => {
    if (sql === undefined) return;
    for (const cleanup of cleanups.reverse()) await cleanup();
    await drop();
    await sql.close();
  });

  test('every tenant’s change arrives, in order, on one run of one connection', async () => {
    forgetUnread();
    const error = spyOn(logger, 'error').mockImplementation(() => undefined);
    cleanups.push(() => error.mockRestore());
    let drops = 0;
    const busAt = async (): Promise<NatsTransport> => {
      const bus = new NatsTransport({ url: natsUrl, app, bucket: 'xnostall', onError: () => 0 });
      await bus.connect();
      bus.onReconnect(() => {
        drops += 1;
      });
      cleanups.push(() => bus.close());
      return bus;
    };
    const node = await busAt();
    const heard: ChangeEnvelope[] = [];
    const gaps = new SeqGapDetector();
    let holes = 0;
    await node.subscribe(CHANGE_SUBJECT_ALL, (payload) => {
      const envelope = parseEnvelope(payload);
      if (envelope === null) return;
      if (gaps.observe(envelope)) holes += 1;
      heard.push(envelope);
    });
    const replicator = changeFeedReplicator({
      feed: postgresChangeFeed({
        url: pgUrl,
        slot: SLOT,
        publication: PUBLICATION,
        entities: [TABLE],
      }),
      transport: await busAt(),
      lock: memoryAdvisoryLock(`x:replicator:nostall-${crypto.randomUUID()}`),
    });
    expect(await replicator.start()).toBe(true);
    cleanups.push(() => replicator.stop());

    const insert = (id: string, org: string, at = 'now()') =>
      sql.query(`INSERT INTO ${TABLE} VALUES ('${id}', ${org}, ${at})`);
    const plain = 'a'.repeat(3_900);
    await insert('long', `repeat('a', 3900)`);
    await insert('after-long', `'globex'`);
    await insert('text', `repeat('Acme Corp ', 4000)`);
    await insert('after-text', `'globex'`);
    await insert('unread', `'acme'`, `'infinity'`);
    await insert('after-unread', `'globex'`);
    await waitFor(() => heard.length >= 6);

    const seen = heard.map(({ change }) => [change.after?.id, change.orgId, change.oversized]);
    expect(seen).toEqual([
      ['long', plain, undefined],
      ['after-long', 'globex', undefined],
      ['text', 'Acme Corp '.repeat(4_000), undefined],
      ['after-text', 'globex', undefined],
      ['unread', 'acme', true],
      ['after-unread', 'globex', undefined],
    ]);
    expect({ drops, holes, ...replicator.stats() }).toMatchObject({
      drops: 0,
      holes: 0,
      restarts: 0,
      skipped: 0,
      failure: null,
    });
    const said = error.mock.calls.filter(([event]) => event === 'realtime.change_unread');
    expect(said).toHaveLength(1);
    expect(said[0]?.[1]).toMatchObject({ table: TABLE });
  }, 30_000);
});
