// A change lost on the bus AFTER Postgres was told it had been delivered, over a real slot and a
// real nats-server: the replicator's own connection goes silent, takes the change, and drops. The
// node's connection never does, and nobody writes again. Three ways it goes missing — the
// connection comes back, the process dies with it, or it never dropped at all — and in each the
// node re-reads its live window from Postgres with no later write to show it the hole.
//
// Skips unless TEST_REPLICATION_URL (`wal_level = logical`) and TEST_NATS_URL both name a server.

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { logger } from '@ultimat3/core';
import { entity, entityForTable, text } from '@ultimat3/entity';
import { memoryAdvisoryLock } from './advisory-lock';
import { RingChangeBuffer } from './change-buffer';
import { parseLsn, postgresChangeFeed } from './changefeed';
import { ChannelHub } from './channel';
import type { Transport } from './fanout';
import type { LiveQueryDefinition } from './live-contract';
import { LiveQueryRegistry } from './live-query';
import { patchFromChange } from './matcher-bridge';
import { parseNatsUrl } from './nats-client';
import { type NatsRelay, relayTo, throughRelay } from './nats-relay-fixture';
import { NatsTransport } from './nats-transport';
import { PgConnection } from './pg-connection';
import { changeLsn } from './pg-replication-position';
import { awaitSlotReleased } from './pg-slot-release';
import { bunPgStream, parsePgUrl } from './pg-socket';
import { CHANGE_SUBJECT_ALL, changeFeedReplicator } from './replicator';
import { SeqGapDetector } from './replicator-envelope';
import { SocketRegistry, SyncSocket } from './socket';
import { changeHandler, ProducerKinds } from './sync-bus-handlers';
import { decode } from './sync-protocol';

const pgUrl = Bun.env['TEST_REPLICATION_URL'] ?? '';
const natsUrl = Bun.env['TEST_NATS_URL'] ?? '';
const TABLE = 'x_live_bus_drop';
const SLOT = 'x_live_bus_drop_slot';
const PUBLICATION = 'x_live_bus_drop_pub';
/** Zero wait: the library redials once `lastConnect + wait <= Date.now()`, and the preload freezes it. */
const NO_WAIT = { base: 0, max: 0, factor: 1, jitter: 'none' } as const;

if (entityForTable(TABLE) === undefined) {
  entity(TABLE, { columns: { id: text().primaryKey(), orgId: text() } });
}

const waitFor = async (done: () => boolean, polls = 200): Promise<void> => {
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
    applicationName: 'ultimate-live-bus-drop',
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

describe.skipIf(!ready)(
  'live · a change lost on the bus, past the slot, with no later write',
  () => {
    /** The writer's session and the window's: a query each, never one behind the other. */
    let sql: PgConnection | undefined;
    let reader: PgConnection | undefined;
    let relay: NatsRelay | undefined;
    const cleanups: (() => Promise<void> | void)[] = [];
    const app = `bus-drop-${crypto.randomUUID()}`;

    const busAt = async (url: string): Promise<NatsTransport> => {
      const bus = new NatsTransport({
        url,
        app,
        bucket: 'xbusdrop',
        presenceBucket: 'first-use',
        legacySubjects: false,
        backoff: NO_WAIT,
        onError: () => undefined,
      });
      await bus.connect();
      cleanups.push(() => bus.close());
      return bus;
    };

    const feed = (statusIntervalMs: number) =>
      postgresChangeFeed({
        url: pgUrl,
        slot: SLOT,
        publication: PUBLICATION,
        entities: [TABLE],
        statusIntervalMs,
      });

    /** One replicator PROCESS: its own grant, its own feed, its own bus connection. */
    const process = async (transport: Transport, statusIntervalMs = 60_000) => {
      const source = feed(statusIntervalMs);
      const lock = memoryAdvisoryLock(`x:replicator:bus-drop-${crypto.randomUUID()}`);
      const replicator = changeFeedReplicator({ feed: source, transport, lock });
      expect(await replicator.start()).toBe(true);
      cleanups.push(() => replicator.stop());
      return { replicator, source };
    };

    const insert = (id: string) => {
      if (sql === undefined) return expect.unreachable('the writer was not opened');
      return sql.query(`INSERT INTO ${TABLE} (id, org_id) VALUES ('${id}', 'o1')`);
    };

    /** A sync node's whole read path for one live query, and what its page was last shown. */
    const page = async () => {
      const connection = reader ?? expect.unreachable('the reader was not opened');
      const window: LiveQueryDefinition = {
        name: `busDrop${crypto.randomUUID().slice(0, 8)}`,
        entities: [TABLE],
        snapshot: async () => {
          // Take the floor before reading rows, in the same orderable format as WAL changes.
          const [at] = await connection.query('SELECT pg_current_wal_lsn()::text');
          const position = at?.[0];
          if (typeof position !== 'string') {
            return expect.unreachable('missing snapshot WAL position');
          }
          const lsn = changeLsn(BigInt(`0x${parseLsn(position)}`), 0);
          const rows = await connection.query(`SELECT id FROM ${TABLE} ORDER BY id`);
          return { rows: rows.map((row) => ({ id: String(row[0]) })), lsn };
        },
        visible: () => true,
        matcher: () => ({
          entities: [TABLE],
          match: (change) => {
            const patch = patchFromChange(change);
            return { patches: patch === null ? [] : [patch], refill: false };
          },
        }),
      };
      const bus = await busAt(natsUrl);
      const sockets = new SocketRegistry();
      const registry = new LiveQueryRegistry({ source: new RingChangeBuffer() }).register(window);
      const hub = new ChannelHub({ transport: bus, sockets });
      const changes: string[] = [];
      let snapshots: string[][] = [];
      const socket = new SyncSocket({
        ws: {
          send: (raw) => {
            const frame = decode(raw);
            if (frame.type === 'snapshot') {
              snapshots = [...snapshots, frame.rows.map((row) => String(row.id))];
            }
            if (frame.type === 'patch') {
              changes.push(...frame.patches.map((patch) => String(patch.id)));
            }
            return raw.length;
          },
          close: () => undefined,
          subscribe: () => undefined,
          unsubscribe: () => undefined,
          getBufferedAmount: () => 0,
        },
        clientBuildId: 'b',
        serverBuildId: 'b',
        actor: null,
      });
      sockets.add(socket);
      await bus.subscribe(
        CHANGE_SUBJECT_ALL,
        changeHandler({
          registry,
          hub,
          gaps: new SeqGapDetector(),
          producers: new ProducerKinds(),
        }),
      );
      const opened = await registry.subscribe({ socket, name: window.name, input: {}, sid: 's1' });
      socket.send(opened.frame);
      /** Every row the page has been told of, by a patch or by its latest snapshot. */
      const shows = (id: string): boolean =>
        changes.includes(id) || (snapshots.at(-1) ?? []).includes(id);
      return { shows, changes, reread: () => snapshots.length - 1 };
    };

    const dropFixture = async (sql: PgConnection): Promise<void> => {
      await sql.query(`DROP PUBLICATION IF EXISTS ${PUBLICATION}`);
      // The walsender can still hold the slot briefly after the feed has stopped.
      const [slot] = await sql.query(
        `SELECT active_pid FROM pg_replication_slots WHERE slot_name = '${SLOT}'`,
      );
      expect(await awaitSlotReleased(sql, SLOT, slot?.[0])).toBe(true);
      await sql.query(
        `SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = '${SLOT}'`,
      );
      await sql.query(`DROP TABLE IF EXISTS ${TABLE}`);
    };

    beforeEach(async () => {
      expect([sql, reader, relay]).toEqual([undefined, undefined, undefined]);
      sql = await admin();
      reader = await admin();
      // An existing slot can announce a startup tail and trigger a repair before the cut.
      await dropFixture(sql);
      await sql.query(`CREATE TABLE ${TABLE} (id text PRIMARY KEY, org_id text NOT NULL)`);
      await sql.query(`CREATE PUBLICATION ${PUBLICATION} FOR TABLE ${TABLE}`);
      const target = parseNatsUrl(natsUrl);
      relay = await relayTo(target.host, target.port);
    });

    const settle = async (): Promise<void> => {
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    };

    afterEach(async () => {
      const [writer, window, proxy] = [sql, reader, relay];
      sql = undefined;
      reader = undefined;
      relay = undefined;
      try {
        proxy?.stop();
        if (writer !== undefined) await dropFixture(writer);
      } finally {
        try {
          await writer?.close();
        } finally {
          await window?.close();
        }
      }
    });

    test('its connection comes back: the node re-reads at the reconnect', async () => {
      if (relay === undefined) return expect.unreachable('the relay was not opened');
      const warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
      try {
        const view = await page();
        const producer = await busAt(throughRelay(natsUrl, relay.port));
        const { replicator } = await process(producer);
        let reconnected = false;
        cleanups.push(
          producer.onReconnect(() => {
            reconnected = true;
          }),
        );
        await insert('a1');
        await waitFor(() => view.shows('a1'));
        expect({ patches: view.changes, repairs: view.reread() }).toEqual({
          patches: ['a1'],
          repairs: 0,
        });

        relay.hold();
        await insert('a2');
        await waitFor(() => replicator.stats().published === 2);
        // Taken: the feed confirms the slot past it, and nothing here knows it never left.
        expect(replicator.stats()).toMatchObject({ published: 2, failure: null });
        expect(view.shows('a2')).toBe(false);
        expect(reconnected).toBe(false);
        relay.cut();
        relay.release();

        await waitFor(() => view.shows('a2'));
        expect(reconnected).toBe(true);
        expect(view.shows('a2')).toBe(true);
        expect(view.changes).not.toContain('a2');
        expect(view.reread()).toBe(1);
      } finally {
        await settle();
        warn.mockRestore();
      }
    }, 30_000);

    test('the process dies with it: the node re-reads when the next run starts', async () => {
      if (relay === undefined || sql === undefined)
        return expect.unreachable('setup did not finish');
      const warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
      try {
        const view = await page();
        const doomedBus = await busAt(throughRelay(natsUrl, relay.port));
        const doomed = await process(doomedBus, 50);
        await insert('b1');
        await waitFor(() => view.changes.includes('b1'));
        relay.hold();
        await insert('b2');
        await waitFor(() => doomed.replicator.stats().published === 2);
        const [at] = await sql.query('SELECT pg_current_wal_lsn()::text');
        const past = `SELECT confirmed_flush_lsn >= '${at?.[0]}'::pg_lsn FROM pg_replication_slots WHERE slot_name = '${SLOT}'`;
        let confirmed = false;
        for (let poll = 0; poll < 200 && !confirmed; poll += 1) {
          const [answer] = await sql.query(past);
          confirmed = answer?.[0] === 't';
          // real-clock: the slot is confirmed on the walsender's time
          if (!confirmed) await Bun.sleep(25);
        }
        expect(confirmed).toBe(true);
        // Killed: both sockets gone with what they held, and nobody left to come back and say so.
        doomed.source.abandon();
        await doomedBus.close();
        relay.cut();
        relay.release();
        expect(view.shows('b2')).toBe(false);

        const next = await process(await busAt(natsUrl));
        await waitFor(() => view.shows('b2'));
        expect(view.shows('b2')).toBe(true);
        // Never delivered again: the slot was past it, so the re-read is the only way it arrives.
        expect(next.replicator.stats().published).toBe(0);
      } finally {
        await settle();
        warn.mockRestore();
      }
    }, 30_000);

    test('nothing dropped — it was lost inside the bus: the node re-reads at the next confirm', async () => {
      const warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
      try {
        const view = await page();
        const bus = await busAt(natsUrl);
        const lossy: Transport = {
          name: bus.name,
          shared: bus.shared,
          publish: (subject, payload) =>
            payload.includes('"c2"') ? Promise.resolve() : bus.publish(subject, payload),
          subscribe: (subject, handler) => bus.subscribe(subject, handler),
          onReconnect: (listener) => bus.onReconnect(listener),
          close: () => bus.close(),
        };
        await process(lossy, 100);
        await insert('c1');
        await waitFor(() => view.changes.includes('c1'));
        await insert('c2');
        await waitFor(() => view.shows('c2'));
        expect(view.shows('c2')).toBe(true);
        expect(view.changes).not.toContain('c2');
      } finally {
        await settle();
        warn.mockRestore();
      }
    }, 30_000);
  },
);
