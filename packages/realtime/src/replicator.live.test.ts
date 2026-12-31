// A replicator restart against a real Postgres slot, read by a sync node's gap detector (and the
// handover the node reads beside it): a stop and a start of one replicator, and a NEW process after
// a clean stop — a deploy — both chain, so no subscriber is re-snapshotted; a crash costs one, and
// so does a run that comes back after another process confirmed the slot past it, and a deploy that
// adds a table: the run before it passed over what was written there.
// Skips unless TEST_REPLICATION_URL names a server with `wal_level = logical`.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { entity, entityForTable, text } from '@ultimat3/entity';
import { type AdvisoryLock, memoryAdvisoryLock } from './advisory-lock';
import { parseLsn, postgresChangeFeed } from './changefeed';
import { InProcessTransport, type Transport } from './fanout';
import { PgConnection } from './pg-connection';
import { bunPgStream, parsePgUrl } from './pg-socket';
import { CHANGE_SUBJECT_PREFIX, changeFeedReplicator, type Replicator } from './replicator';
import { parseEnvelope, SeqGapDetector } from './replicator-envelope';
import { parseHandover } from './replicator-handover';
import type { Scheduler } from './thundering-herd';

const url = Bun.env['TEST_REPLICATION_URL'] ?? '';
const TABLE = 'x_live_chain_posts';
/** A table only the new build of a deploy knows. */
const ADDED = 'x_live_chain_notes';
const SLOT = 'x_live_chain_slot';
const PUBLICATION = 'x_live_chain_pub';

for (const table of [TABLE, ADDED]) {
  if (entityForTable(table) !== undefined) continue;
  entity(table, { columns: { id: text().primaryKey(), orgId: text() } });
}

/** The preload freezes the clock, so waiting is counted in polls rather than in elapsed time. */
const waitFor = async (done: () => boolean, polls = 400): Promise<void> => {
  // real-clock: a real postgres streams the WAL on its own time, not on any clock this test moves.
  for (let poll = 0; poll < polls && !done(); poll += 1) await Bun.sleep(50);
};

const admin = async (): Promise<PgConnection> => {
  const target = parsePgUrl(url);
  return PgConnection.open({
    stream: await bunPgStream(target),
    user: target.user,
    password: target.password,
    database: target.database,
    applicationName: 'ultimate-live-chain',
  });
};

const logicalWal = async (): Promise<boolean> => {
  if (url === '') return false;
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

/** A lock whose session the test kills: `lose()` lets go and says so, as a dead session would. */
const losableLock = (key: string): AdvisoryLock & { lose(reason: string): void } => {
  const inner = memoryAdvisoryLock(key);
  const listeners = new Set<(reason: string) => void>();
  return {
    key,
    tryAcquire: () => inner.tryAcquire(),
    release: () => inner.release(),
    abandon: () => inner.abandon(),
    onLost: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    lose: (reason) => {
      inner.abandon();
      for (const listener of [...listeners]) listener(reason);
    },
  };
};

/** The bus as one process sees it, losing every payload `drops` names — published, never heard. */
const lossy = (bus: Transport, drops: (payload: string) => boolean): Transport => ({
  name: bus.name,
  shared: bus.shared,
  publish: (subject, payload) =>
    drops(payload) ? Promise.resolve() : bus.publish(subject, payload),
  subscribe: (subject, handler) => bus.subscribe(subject, handler),
  onReconnect: (listener) => bus.onReconnect(listener),
  close: () => bus.close(),
});

describe.skipIf(!ready)('live · a replicator restart and the sync node that reads it', () => {
  let sql: PgConnection;
  const transport = new InProcessTransport();
  let gaps = new SeqGapDetector();
  let changes = 0;
  let invalidations = 0;
  let next = 0;
  /** The rows the node read, in the order they came, each with its position. */
  const heard: { readonly id: string; readonly lsn: string }[] = [];

  const feed = ({ entities = [TABLE], statusIntervalMs = 100 } = {}) =>
    postgresChangeFeed({
      url,
      slot: SLOT,
      publication: PUBLICATION,
      entities,
      statusIntervalMs,
    });
  // One lock per process: a new process takes a grant the last one let go of, or never held.
  const lock = () => memoryAdvisoryLock(`x:replicator:live-chain-${crypto.randomUUID()}`);
  /**
   * Until the slot is confirmed through everything written so far — a commit, then its keepalive. Only
   * behind a row that was READ: the test server commits asynchronously, so a write it has acknowledged
   * is not in `pg_current_wal_lsn()` before it is flushed, and nothing is decoded before that.
   */
  const confirmedThroughNow = async (): Promise<void> => {
    const [row] = await sql.query('SELECT pg_current_wal_lsn()::text');
    const target = row?.[0] ?? '';
    const through = `SELECT confirmed_flush_lsn >= '${target}'::pg_lsn FROM pg_replication_slots WHERE slot_name = '${SLOT}'`;
    for (let poll = 0; poll < 400; poll += 1) {
      const [answer] = await sql.query(through);
      if (answer?.[0] === 't') return;
      // real-clock: the slot is confirmed on the walsender's time, by a status update it reads.
      await Bun.sleep(50);
    }
  };
  /** Until the node read THIS row: a run may first be sent again what the one before it had read. */
  const write = async (): Promise<string> => {
    next += 1;
    const id = `c${next}`;
    await sql.query(`INSERT INTO ${TABLE} (id, org_id) VALUES ('${id}', 'org-1')`);
    await waitFor(() => heard.at(-1)?.id === id);
    return id;
  };
  /** Whether the slot is past the last row the node read, so that Postgres sends that one no more. */
  const slotIsPastWhatWasRead = async (): Promise<boolean> => {
    const [row] = await sql.query(
      `SELECT confirmed_flush_lsn::text FROM pg_replication_slots WHERE slot_name = '${SLOT}'`,
    );
    return parseLsn(row?.[0] ?? '') > (heard.at(-1)?.lsn ?? '').slice(0, 16);
  };

  beforeAll(async () => {
    sql = await admin();
    await sql.query(`DROP PUBLICATION IF EXISTS ${PUBLICATION}`);
    await sql.query(
      `SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = '${SLOT}'`,
    );
    await sql.query(`DROP TABLE IF EXISTS ${TABLE}, ${ADDED}`);
    await sql.query(`CREATE TABLE ${TABLE} (id text PRIMARY KEY, org_id text NOT NULL)`);
    await sql.query(`CREATE PUBLICATION ${PUBLICATION} FOR TABLE ${TABLE}`);
    await transport.subscribe(`${CHANGE_SUBJECT_PREFIX}.>`, (payload) => {
      const handover = parseHandover(payload);
      if (handover !== null) {
        if (gaps.handOver(handover)) invalidations += 1;
        return;
      }
      const envelope = parseEnvelope(payload);
      if (envelope === null) return;
      changes += 1;
      heard.push({ id: String(envelope.change.after?.['id']), lsn: envelope.change.lsn });
      if (gaps.observe(envelope)) invalidations += 1;
    });
  });

  // What a sync node remembers of the runs it saw: a crash one test stages is no other's history.
  beforeEach(() => {
    gaps = new SeqGapDetector();
  });

  afterAll(async () => {
    if (sql === undefined) return;
    await transport.close();
    await sql.query(`DROP PUBLICATION IF EXISTS ${PUBLICATION}`);
    await sql.query(
      `SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = '${SLOT}'`,
    );
    await sql.query(`DROP TABLE IF EXISTS ${TABLE}, ${ADDED}`);
    await sql.close();
  });

  test('stop() then start(): the new run chains on, no window is invalidated', async () => {
    const [changesBefore, invalidationsBefore] = [changes, invalidations];
    const replicator: Replicator = changeFeedReplicator({ feed: feed(), transport, lock: lock() });
    expect(await replicator.start()).toBe(true);
    await write();
    await write();
    await replicator.stop();
    expect(await replicator.start()).toBe(true);
    await write();
    await replicator.stop();
    expect(changes - changesBefore).toBe(3);
    expect(invalidations - invalidationsBefore).toBe(0);
  }, 60_000);

  test('a clean stop, then a NEW process — a deploy: no window is invalidated', async () => {
    const before = invalidations;
    const old = changeFeedReplicator({ feed: feed(), transport, lock: lock() });
    expect(await old.start()).toBe(true);
    await write();
    await old.stop();
    const next = changeFeedReplicator({ feed: feed(), transport, lock: lock() });
    expect(await next.start()).toBe(true);
    await write();
    await write();
    await next.stop();
    expect(invalidations - before).toBe(0);
  }, 60_000);

  // New `sync` nodes roll first, so a page reads the added table while the old replicator still runs.
  // That one passes over what is written there, and confirms the slot past it.
  test('a deploy that adds a table: exactly one, and what is written there next is heard', async () => {
    const before = invalidations;
    const old = changeFeedReplicator({ feed: feed(), transport, lock: lock() });
    expect(await old.start()).toBe(true);
    await write();
    await sql.query(`CREATE TABLE ${ADDED} (id text PRIMARY KEY, org_id text NOT NULL)`);
    await sql.query(`INSERT INTO ${ADDED} (id, org_id) VALUES ('passed-over', 'org-1')`);
    await write();
    await old.stop();
    const deployed = feed({ entities: [TABLE, ADDED] });
    const deployment = changeFeedReplicator({ feed: deployed, transport, lock: lock() });
    expect(await deployment.start()).toBe(true);
    await sql.query(`INSERT INTO ${ADDED} (id, org_id) VALUES ('carried', 'org-1')`);
    await waitFor(() => heard.at(-1)?.id === 'carried');
    await write();
    await deployment.stop();
    expect(heard.map(({ id }) => id)).toContain('carried');
    expect(heard.map(({ id }) => id)).not.toContain('passed-over');
    expect(invalidations - before).toBe(1);
  }, 60_000);

  // The second: a run that stopped between a row and its commit is confirmed below that row, and the
  // next one is sent it again.
  test.each(['nothing', 'its last row'])(
    'a crash after the slot confirmed past what the node read, with %s of the run before it sent again: exactly one',
    async (again) => {
      if (again === 'its last row') {
        const unconfirmed = feed({ statusIntervalMs: 60_000 });
        const earlier = changeFeedReplicator({ feed: unconfirmed, transport, lock: lock() });
        expect(await earlier.start()).toBe(true);
        await write();
        unconfirmed.abandon();
        gaps = new SeqGapDetector();
      }
      const before = invalidations;
      const doomed = feed();
      const old = changeFeedReplicator({ feed: doomed, transport, lock: lock() });
      expect(await old.start()).toBe(true);
      await write();
      // Through the write itself: any earlier movement of the slot (a fresh one confirms its start
      // on the first status update) would leave the change to be replayed, and nothing to detect.
      await confirmedThroughNow();
      expect(await slotIsPastWhatWasRead()).toBe(true);
      // Killed: the socket drops, nothing is confirmed or said on the way out.
      doomed.abandon();
      const next = changeFeedReplicator({ feed: feed(), transport, lock: lock() });
      expect(await next.start()).toBe(true);
      await write();
      await write();
      await next.stop();
      expect(invalidations - before).toBe(1);
    },
    60_000,
  );

  test('a run that lost its lock, after its successor confirmed past what the node read: one', async () => {
    const bus = new InProcessTransport();
    const node = new SeqGapDetector();
    const seen: string[] = [];
    let missed = 0;
    await bus.subscribe(`${CHANGE_SUBJECT_PREFIX}.>`, (payload) => {
      const handover = parseHandover(payload);
      if (handover !== null) {
        if (node.handOver(handover)) missed += 1;
        return;
      }
      const envelope = parseEnvelope(payload);
      if (envelope === null) return;
      seen.push(String(envelope.change.after?.['id']));
      if (node.observe(envelope)) missed += 1;
    });
    const insert = (id: string) =>
      sql.query(`INSERT INTO ${TABLE} (id, org_id) VALUES ('${id}', 'org-1')`);
    const key = `x:replicator:live-cut-${crypto.randomUUID()}`;
    // P1's takeover loop waits on this: the test says when it asks again.
    const retries: (() => void)[] = [];
    const held: Scheduler = (fn) => {
      retries.push(fn);
      return () => undefined;
    };
    const p1Lock = losableLock(key);
    const p1 = changeFeedReplicator({ feed: feed(), transport: bus, lock: p1Lock, schedule: held });
    expect(await p1.start()).toBe(true);
    await insert('cut-a');
    await waitFor(() => seen.includes('cut-a'));
    await confirmedThroughNow();
    p1Lock.lose('the session was terminated');
    expect(p1.running).toBe(false);
    // P2 takes over; the node never hears `cut-c`, and P2 dies with nothing said.
    const p2Feed = feed();
    const p2Lock = memoryAdvisoryLock(key);
    const p2Bus = lossy(bus, (payload) => payload.includes('"cut-c"'));
    const p2 = changeFeedReplicator({
      feed: p2Feed,
      transport: p2Bus,
      lock: p2Lock,
      schedule: held,
    });
    expect(await p2.start()).toBe(true);
    await insert('cut-b');
    await waitFor(() => seen.includes('cut-b'));
    await insert('cut-c');
    await waitFor(() => p2.stats().published === 2);
    await confirmedThroughNow();
    p2Feed.abandon();
    p2Lock.abandon();
    // A takeover with no handover is a crash to the node: that one is paid already.
    const before = missed;
    // P1 asks again, resuming from ITS last lsn — below where the slot now stands.
    for (const fn of retries.splice(0)) fn();
    await waitFor(() => p1.running);
    await insert('cut-d');
    await waitFor(() => seen.includes('cut-d'));
    await p1.stop();
    expect(seen).not.toContain('cut-c');
    expect(missed - before).toBe(1);
    await bus.close();
  }, 60_000);
});
