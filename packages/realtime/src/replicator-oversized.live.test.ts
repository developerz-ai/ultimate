// A row too big for the bus, over a real slot and a real nats-server: the change goes out without
// the values that do not fit, the node re-reads what shows that row, and every other tenant's
// changes keep coming. Refused and retried, it stopped live updates for the whole app.
//
// Skips unless TEST_REPLICATION_URL (`wal_level = logical`) and TEST_NATS_URL both name a server.

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { logger } from '@ultimat3/core';
import { entity, entityForTable, text } from '@ultimat3/entity';
import { memoryAdvisoryLock } from './advisory-lock';
import { postgresChangeFeed } from './changefeed';
import { NatsTransport } from './nats-transport';
import { PgConnection } from './pg-connection';
import { bunPgStream, parsePgUrl } from './pg-socket';
import { CHANGE_SUBJECT_ALL, changeFeedReplicator } from './replicator';
import { type ChangeEnvelope, parseEnvelope, SeqGapDetector } from './replicator-envelope';

const pgUrl = Bun.env['TEST_REPLICATION_URL'] ?? '';
const natsUrl = Bun.env['TEST_NATS_URL'] ?? '';
const TABLE = 'x_live_oversized';
const SLOT = 'x_live_oversized_slot';
const PUBLICATION = 'x_live_oversized_pub';

if (entityForTable(TABLE) === undefined) {
  entity(TABLE, {
    tenant: 'orgId',
    columns: { id: text().primaryKey(), orgId: text(), title: text(), body: text() },
  });
}

const waitFor = async (done: () => boolean, polls = 240): Promise<void> => {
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
    applicationName: 'ultimate-live-oversized',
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

describe.skipIf(!ready)('live · a row over the server’s max_payload', () => {
  let sql: PgConnection;
  const cleanups: (() => Promise<void> | void)[] = [];
  const app = `oversized-${crypto.randomUUID()}`;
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
      `CREATE TABLE ${TABLE} (id text PRIMARY KEY, org_id text NOT NULL, title text NOT NULL, body text NOT NULL)`,
    );
    await sql.query(`CREATE PUBLICATION ${PUBLICATION} FOR TABLE ${TABLE}`);
  });
  afterAll(async () => {
    if (sql === undefined) return;
    for (const cleanup of cleanups.reverse()) await cleanup();
    await drop();
    await sql.close();
  });

  test('goes out without the value, once in the log, and the stream goes on', async () => {
    const busAt = async (): Promise<NatsTransport> => {
      const bus = new NatsTransport({ url: natsUrl, app, bucket: 'xoversized', onError: () => 0 });
      await bus.connect();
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
    const warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
    cleanups.push(() => warn.mockRestore());
    const replicator = changeFeedReplicator({
      feed: postgresChangeFeed({
        url: pgUrl,
        slot: SLOT,
        publication: PUBLICATION,
        entities: [TABLE],
      }),
      transport: await busAt(),
      lock: memoryAdvisoryLock(`x:replicator:oversized-${crypto.randomUUID()}`),
    });
    expect(await replicator.start()).toBe(true);
    cleanups.push(() => replicator.stop());

    const secret = 'do-not-log-me ';
    const insert = (id: string, org: string, body: string) =>
      sql.query(`INSERT INTO ${TABLE} VALUES ('${id}', '${org}', 'title of ${id}', ${body})`);
    await insert('big', 'acme', `repeat('${secret}', 100000)`);
    await insert('small', 'globex', `'hi'`);
    await sql.query(`UPDATE ${TABLE} SET body = body || 'more' WHERE id = 'big'`);
    await insert('last', 'globex', `'hi'`);
    await waitFor(() => heard.length >= 4);

    expect(heard.map(({ change }) => [change.op, change.after?.id, change.oversized])).toEqual([
      ['insert', 'big', true],
      ['insert', 'small', undefined],
      ['update', 'big', true],
      ['insert', 'last', undefined],
    ]);
    const [big] = heard;
    expect(big?.change).toMatchObject({ table: TABLE, orgId: 'acme', omitted: ['body'] });
    expect(big?.change.after).toEqual({ id: 'big', orgId: 'acme', title: 'title of big' } as never);
    // The sequence has no hole: nothing is re-read but what shows this row.
    expect([holes, replicator.stats().restarts]).toEqual([0, 0]);
    const said = warn.mock.calls.filter(([event]) => event === 'realtime.change_oversized');
    expect(said).toHaveLength(1);
    expect(said[0]?.[1]).toMatchObject({ table: TABLE, omitted: ['body'] });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);
  }, 30_000);
});
