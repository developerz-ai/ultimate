// Every open page holds what the database holds, with nothing written after to say so: against a real
// Postgres, its own change stream and its own rule for when a commit is seen.
//
// Skips unless TEST_REPLICATION_URL names a server with `wal_level = logical` — see
// `pg-replication.live.test.ts` for the one-line container.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ctxOf, userActor } from '@ultimat3/core';
import { type DbClient, postgresClient, setDbClient, sql } from '@ultimat3/db';
import { clearRegistry, entity, entityForTable, integer, text } from '@ultimat3/entity';
import {
  commitReader,
  from,
  type QueryPolicy,
  query,
  resetQueries,
  type SeenCommits,
  t,
} from '@ultimat3/query';
import { registerQuery } from '@ultimat3/query/loader';
import { applyPatches } from './apply-patches';
import { RingChangeBuffer } from './change-buffer';
import { formatLsn, type PostgresChangeFeed, postgresChangeFeed } from './changefeed';
import type { LiveRow } from './json';
import { liveQueryDefinition } from './live-definition';
import { LiveQueryRegistry, type LiveQueryRegistryOptions } from './live-query';
import { SyncSocket, type WsLike } from './socket';
import { decode } from './sync-protocol';
import { timeoutScheduler } from './thundering-herd';

const url = Bun.env['TEST_REPLICATION_URL'];
const ready = url !== undefined && url !== '';
const TABLE = 'x_level_notes';
const SLOT = 'x_level_slot';
const PUBLICATION = 'x_level_pub';
const ROOMS = Array.from({ length: 25 }, (_, at) => at + 1);
/** A room of nobody else, read by a statement of its own: the pages of the other rooms read on meanwhile. */
const LOCKED = 27;

const everyone: QueryPolicy = {
  kind: 'allow',
  label: 'note:read',
  permissions: [],
  children: [],
  run: () => ({ allowed: true }),
};

// What the stream's decoder reads a column's type off.
if (entityForTable(TABLE) === undefined) {
  entity(TABLE, {
    columns: { id: text().collate('C').primaryKey(), room: integer(), body: text() },
  });
}
// File scope, so a skipped suite still unregisters what its module body registered.
afterAll(() => {
  clearRegistry();
  resetQueries();
});

let sockets = 0;
/** One page on one room: what it shows, folded from what its socket was sent. */
class Page {
  rows: readonly LiveRow[] = [];
  constructor(
    readonly registry: LiveQueryRegistry,
    readonly room: number,
  ) {}
  async open(): Promise<this> {
    sockets += 1;
    const ws: WsLike = {
      send: (data) => {
        const frame = decode(data);
        if (frame.type === 'snapshot') this.rows = frame.rows;
        if (frame.type === 'patch') this.rows = applyPatches(this.rows, frame.patches);
        return data.length;
      },
      close: () => undefined,
      subscribe: () => undefined,
      unsubscribe: () => undefined,
      getBufferedAmount: () => 0,
    };
    const actor = userActor({ id: 'alice' });
    const id = `s-${String(sockets)}`;
    const socket = new SyncSocket({ ws, id, clientBuildId: 'b', serverBuildId: 'b', actor });
    const answer = socket.send.bind(socket);
    const asked = { socket, name: 'levelNotes', input: { room: this.room }, sid: 'one', answer };
    await this.registry.subscribe(asked);
    return this;
  }
}

describe.skipIf(!ready)('live · a page and the database it shows', () => {
  let client: DbClient & { close(): Promise<void> };
  let feed: PostgresChangeFeed;
  /** Told by the stream, and one the tests tell. */
  let registry: LiveQueryRegistry;
  let alone: LiveQueryRegistry;

  let target: Parameters<typeof liveQueryDefinition>[0];
  /** Told each time a node asked which commits a read would hold, with the answer. */
  let answered: (seen: SeenCommits) => void = () => undefined;

  /** What the stream's changes set off, each a read of the table for every window it moves. */
  const delivered: Promise<unknown>[] = [];

  /** A node: its own registry over the one query. */
  const node = (
    options: Pick<LiveQueryRegistryOptions, 'readDeadlineMs' | 'schedule'> = {},
  ): LiveQueryRegistry => {
    const made: LiveQueryRegistry = new LiveQueryRegistry({
      source: new RingChangeBuffer(),
      ...options,
    });
    const ctx = ctxOf({ role: 'sync', buildId: 'b' });
    const commits = () => {
      const read = commitReader();
      if (read === undefined) return undefined;
      return async () => {
        const seen = await read();
        answered(seen);
        return seen;
      };
    };
    const definition = liveQueryDefinition(target, { ctx, lsn: () => made.lastLsn });
    return made.register({ ...definition, commits });
  };
  const run = (text: string): Promise<unknown> => client.query({ text, values: [] });
  const stored = async (room: number): Promise<readonly object[]> =>
    await client.query(
      sql`select id, room, body from x_level_notes where room = ${room} order by id`,
    );
  /** The rooms whose page shows something else than the table, once they had a moment to level. */
  const behind = async (pages: readonly Page[]): Promise<readonly number[]> => {
    let out: number[] = [];
    for (let poll = 0; poll < 100; poll += 1) {
      out = [];
      for (const page of pages) {
        if (!Bun.deepEquals(page.rows, await stored(page.room))) out.push(page.room);
      }
      if (out.length === 0) return out;
      // real-clock: the walsender decodes and streams the commit on its own time
      await Bun.sleep(20);
    }
    return out;
  };
  const reset = async (): Promise<void> => {
    await run(`drop publication if exists ${PUBLICATION}`);
    await run(
      `select pg_drop_replication_slot(slot_name) from pg_replication_slots where slot_name = '${SLOT}'`,
    );
    await run(`drop table if exists ${TABLE}`);
  };

  beforeAll(async () => {
    client = postgresClient({ url: url ?? '', role: 'sync' });
    await reset();
    await run(`create table ${TABLE} (id text collate "C" primary key, room int, body text)`);
    await run(`alter table ${TABLE} replica identity full`);
    await run(
      `insert into ${TABLE} select 'r' || room || '-' || at, room, 'first' from generate_series(1, 26) room, generate_series(1, 3) at`,
    );
    setDbClient(client);
    resetQueries();
    target = registerQuery(
      'levelNotes',
      query({
        input: t.object({ room: t.number }),
        policy: everyone,
        live: true,
        sql: ({ room }) =>
          from<LiveRow & { readonly room: number }>(
            TABLE,
            async () =>
              await client.query(
                room === LOCKED
                  ? sql`select id, room, body from x_level_notes order by id, body`
                  : sql`select id, room, body from x_level_notes order by id`,
              ),
          )
            .where({ room })
            .orderBy('id')
            .limit(50),
      }),
    );
    registry = node();
    alone = node();
    const options = { url: url ?? '', slot: SLOT, publication: PUBLICATION, entities: [TABLE] };
    feed = postgresChangeFeed({ ...options, statusIntervalMs: 250 });
    await feed.start({
      onChange: (event) => {
        delivered.push(registry.deliver(event));
      },
    });
  });

  afterAll(async () => {
    if (client === undefined) return;
    await feed?.stop();
    // The last ones may still read, and the table goes next.
    await Promise.all(delivered);
    await reset();
    setDbClient(undefined);
    await client.close();
  });

  test.each([
    ['a column of a row changed', "update x_level_notes set body = 'second' where id like '%-1'"],
    ['a row was deleted', "delete from x_level_notes where id like '%-2'"],
    ['a row left the room', "update x_level_notes set room = 26 where id like '%-3'"],
  ])('one that opens right after a write leaves none behind: %s', async (_what, write) => {
    const first = await Promise.all(ROOMS.map((room) => new Page(registry, room).open()));
    // Past the first change this node hears of, from which on a read says where it stands.
    await run("insert into x_level_notes values ('r1-0', 1, 'said') on conflict do nothing");
    expect(await behind(first)).toEqual([]);
    await run(write);
    const second = await Promise.all(ROOMS.map((room) => new Page(registry, room).open()));
    expect(await behind([...first, ...second])).toEqual([]);
  });

  test('a change told before its commit is seen is shown as soon as it is', async () => {
    const page = await new Page(alone, 26).open();
    const writer = new Bun.SQL(url ?? '', { max: 1 });
    let commit = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      commit = resolve;
    });
    let told: Promise<number> | undefined;
    let txid = '';
    const unseen = new Promise<void>((resolve) => {
      answered = (seen) => {
        if (txid !== '' && !seen(txid)) resolve();
      };
    });
    const written = writer.begin(async (tx) => {
      await tx.unsafe("insert into x_level_notes values ('r26-9', 26, 'late')");
      const [row] = await tx.unsafe('select pg_current_xact_id()::text as xid');
      // As the stream spells it, which counts in 32 bits.
      txid = String(BigInt(row.xid) % 2n ** 32n);
      const after = { id: 'r26-9', room: 26, body: 'late' };
      const facts = { orgId: null, at: 1_000, write: null, before: null };
      const change = { ...facts, table: TABLE, op: 'insert' as const, after, lsn: formatLsn(1) };
      told = alone.deliver({ ...change, txid });
      await held;
    });
    try {
      // The change is at the door, and the database said that no read would hold its commit.
      await Promise.race([unseen, written]);
      // Nothing a read may claim yet, and nothing shown.
      expect(alone.lastLsn).toBe('');
      expect(page.rows.map((row) => row.id)).not.toContain('r26-9');
      commit();
      await written;
      await told;
      expect(alone.lastLsn).toBe(formatLsn(1));
      expect(await behind([page])).toEqual([]);
      expect(page.rows.map((row) => row.id)).toContain('r26-9');
    } finally {
      // Whatever came of it: the table is dropped after, which waits for this transaction.
      commit();
      await written.catch(() => undefined);
      await writer.close();
    }
  });

  test('a read given up at its deadline is over in the database too', async () => {
    const other = new Bun.SQL(url ?? '', { max: 1 });
    const waiting = async (): Promise<number> => {
      const [row] = await other.unsafe(
        "select count(*)::int as waiting from pg_stat_activity where wait_event_type = 'Lock' and query like '%from x_level_notes order by id, body%' and pid <> pg_backend_pid()",
      );
      return row.waiting;
    };
    const blocker = new Bun.SQL(url ?? '', { max: 1 });
    const locked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holding = blocker.begin(async (tx) => {
      await tx.unsafe('lock table x_level_notes in access exclusive mode');
      locked.resolve();
      await release.promise;
    });
    await locked.promise;
    /** Asked until it is `wanted`: the server gets to a statement, and ends one, on its own time. */
    const untilWaiting = async (wanted: number): Promise<number> => {
      let count = await waiting();
      for (let poll = 0; poll < 250 && count !== wanted; poll += 1) {
        // real-clock: see above
        await Bun.sleep(20);
        count = await waiting();
      }
      return count;
    };
    const readDeadlineMs = 12_345;
    let expire = (): void => expect.unreachable('the read has a deadline');
    try {
      const patient = node({
        readDeadlineMs,
        schedule: (fn, ms) => {
          if (ms !== readDeadlineMs) return timeoutScheduler(fn, ms);
          expire = fn;
          return () => undefined;
        },
      });
      const opening = new Page(patient, LOCKED).open();
      void opening.catch(() => undefined);
      // It is in the database, and stands before the lock, before its time is up.
      expect(await untilWaiting(1)).toBe(1);
      expire();
      await expect(opening).rejects.toBeUltimateError('X_TIMEOUT');
      // The lock is held still: nothing but the cancelled statement ended it.
      expect(await untilWaiting(0)).toBe(0);
    } finally {
      // Whatever came of it: every other read of the table waits for this, the next file's too.
      release.resolve();
      await holding;
      await Promise.all([blocker.close(), other.close()]);
    }
  });
});
