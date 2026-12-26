// The claim `X_LIVE_REPLICA_IDENTITY` rests on, proved end to end: a KEYED table on the default
// replica identity — real WAL, real `pgoutput`, a real live query — delivers exactly the right
// patches when a row moves OUT of the window, moves IN, is deleted, or is updated while the window
// never held it. Under DEFAULT an update carries no old tuple and a delete carries the key alone;
// the shared window is what holds the whole row the decision needs.
//
// Skips unless TEST_REPLICATION_URL names a server with `wal_level = logical` — see
// `pg-replication.live.test.ts` for the one-line container.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ctxOf, userActor } from '@ultimat3/core';
import { clearRegistry, entity, entityForTable, text } from '@ultimat3/entity';
import { from, type QueryPolicy, query, resetQueries, t } from '@ultimat3/query';
import { registerQuery } from '@ultimat3/query/loader';
import { RingChangeBuffer } from './change-buffer';
import { type ChangeEvent, type PostgresChangeFeed, postgresChangeFeed } from './changefeed';
import type { LiveRow } from './json';
import { liveQueryDefinition } from './live-definition';
import { LiveQueryRegistry } from './live-query';
import { PgConnection } from './pg-connection';
import { bunPgStream, parsePgUrl } from './pg-socket';
import { SyncSocket, type WsLike } from './socket';
import { decode, type Frame } from './sync-protocol';

const url = Bun.env['TEST_REPLICATION_URL'];
const ready = url !== undefined && url !== '';

const TABLE = 'x_idw_posts';
const SLOT = 'x_idw_slot';
const PUBLICATION = 'x_idw_pub';

interface PostRow extends LiveRow {
  readonly orgId: string;
  readonly status: string;
  readonly title: string;
}

/** Structural, as `live-definition.test.ts` builds one: realtime reaches policy only via query. */
const everyone: QueryPolicy = {
  kind: 'allow',
  label: 'post:read',
  permissions: [],
  children: [],
  run: () => ({ allowed: true }),
};

if (entityForTable(TABLE) === undefined) {
  entity(TABLE, {
    // `collate('C')`: the window is ordered by `id`, and a live order over a text column the matcher
    // orders by code point must say so (`X_LIVE_ORDER_COLLATION`); the table below matches it.
    columns: { id: text().collate('C').primaryKey(), orgId: text(), status: text(), title: text() },
  });
}

// File scope, so a skipped suite still unregisters what its module body registered.
afterAll(() => {
  clearRegistry();
  resetQueries();
});

const connect = async (): Promise<PgConnection> => {
  const target = parsePgUrl(url ?? '');
  return PgConnection.open({
    stream: await bunPgStream(target),
    user: target.user,
    password: target.password,
    database: target.database,
    applicationName: 'ultimate-identity-window-test',
  });
};

class FakeWs implements WsLike {
  readonly frames: Frame[] = [];
  send(data: string): number {
    this.frames.push(decode(data));
    return data.length;
  }
  close(): void {}
  subscribe(): void {}
  unsubscribe(): void {}
  getBufferedAmount(): number {
    return 0;
  }
}

describe.skipIf(!ready)('live · a keyed table on REPLICA IDENTITY DEFAULT', () => {
  let sql: PgConnection;
  let reader: PgConnection;
  let feed: PostgresChangeFeed;
  let registry: LiveQueryRegistry;
  const events: ChangeEvent[] = [];
  const ws = new FakeWs();
  let delivered: Promise<unknown> = Promise.resolve();

  const reset = async (): Promise<void> => {
    await sql.query(`DROP PUBLICATION IF EXISTS ${PUBLICATION}`);
    await sql.query(
      `SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = '${SLOT}'`,
    );
    await sql.query(`DROP TABLE IF EXISTS ${TABLE}`);
  };

  /** Every patch the subscriber was sent for one row, as `op:id`. */
  const patchesOf = (id: string): string[] =>
    ws.frames.flatMap((frame) =>
      frame.type === 'patch'
        ? frame.patches.filter((patch) => patch.id === id).map((patch) => `${patch.op}:${id}`)
        : [],
    );

  /** The decoded changes of one row: each test owns its row, so none reads another's position. */
  const changesOf = (id: string): ChangeEvent[] =>
    events.filter((event) => (event.after ?? event.before)?.id === id);

  /** Waits until `count` changes of the row have been decoded AND delivered to the registry. */
  const settle = async (id: string, count: number): Promise<void> => {
    // real-clock: the walsender decodes and streams the commit on its own time
    for (let poll = 0; poll < 200 && changesOf(id).length < count; poll += 1) await Bun.sleep(25);
    await delivered;
  };

  beforeAll(async () => {
    sql = await connect();
    reader = await connect();
    await reset();
    await sql.query(
      `CREATE TABLE ${TABLE} (id text COLLATE "C" PRIMARY KEY, org_id text NOT NULL, status text NOT NULL, title text NOT NULL)`,
    );
    // DEFAULT, stated so the case cannot drift: the identity under test.
    await sql.query(`ALTER TABLE ${TABLE} REPLICA IDENTITY DEFAULT`);
    await sql.query(
      `INSERT INTO ${TABLE} VALUES
         ('leaves', 'o1', 'published', 'L'),
         ('enters', 'o1', 'draft', 'E'),
         ('held', 'o1', 'draft', 'H'),
         ('outside', 'o1', 'draft', 'O'),
         ('removed', 'o1', 'draft', 'R')`,
    );

    resetQueries();
    const target = registerQuery(
      'publishedPosts',
      query({
        input: t.object({ status: t.string }),
        policy: everyone,
        live: true,
        sql: ({ status }) =>
          from<PostRow>(TABLE, async () =>
            (await reader.query(`SELECT id, org_id, status, title FROM ${TABLE} ORDER BY id`)).map(
              ([id, orgId, rowStatus, title]) => ({
                id: id ?? '',
                orgId: orgId ?? '',
                status: rowStatus ?? '',
                title: title ?? '',
              }),
            ),
          )
            .where({ status })
            .orderBy('id')
            .limit(50),
      }),
    );
    registry = new LiveQueryRegistry({ source: new RingChangeBuffer() });
    registry.register(
      liveQueryDefinition(target, { ctx: ctxOf({ role: 'sync', buildId: 'build-1' }) }),
    );
    const socket = new SyncSocket({
      ws,
      id: 's-1',
      clientBuildId: 'build-1',
      serverBuildId: 'build-1',
      actor: userActor({ id: 'alice', orgId: 'o1' }),
    });

    feed = postgresChangeFeed({
      url: url ?? '',
      slot: SLOT,
      publication: PUBLICATION,
      entities: [TABLE],
      statusIntervalMs: 250,
    });
    await feed.start({
      onChange: (event) => {
        events.push(event);
        delivered = delivered.then(() => registry.deliver(event));
      },
    });
    const { frame } = await registry.subscribe({
      socket,
      name: 'publishedPosts',
      input: { status: 'published' },
    });
    if (frame.type !== 'snapshot') return expect.unreachable('expected a snapshot');
    expect(frame.rows.map((row) => row.id)).toEqual(['leaves']);
  });

  afterAll(async () => {
    if (sql === undefined) return;
    await feed?.stop();
    await reset();
    await reader.close();
    await sql.close();
  });

  test('an update moving a row OUT of the filter removes it — with no old tuple at all', async () => {
    await sql.query(`UPDATE ${TABLE} SET status = 'draft' WHERE id = 'leaves'`);
    await settle('leaves', 1);
    expect(changesOf('leaves')[0]?.op).toBe('update');
    // DEFAULT on a non-key update: Postgres sends NO before-image.
    expect(changesOf('leaves')[0]?.before).toBeNull();
    expect(patchesOf('leaves')).toEqual(['delete:leaves']);
  });

  test('an update moving a row IN inserts it, whole', async () => {
    await sql.query(`UPDATE ${TABLE} SET status = 'published' WHERE id = 'enters'`);
    await settle('enters', 1);
    expect(changesOf('enters')[0]?.before).toBeNull();
    expect(patchesOf('enters')).toEqual(['insert:enters']);
    const patch = ws.frames
      .flatMap((frame) => (frame.type === 'patch' ? frame.patches : []))
      .find((each) => each.id === 'enters');
    expect(patch?.row).toMatchObject({ id: 'enters', status: 'published', title: 'E' });
  });

  test('a delete of a held row, whose before-image is the key alone, deletes it', async () => {
    await sql.query(`UPDATE ${TABLE} SET status = 'published' WHERE id = 'held'`);
    await settle('held', 1);
    await sql.query(`DELETE FROM ${TABLE} WHERE id = 'held'`);
    await settle('held', 2);
    const before: Readonly<Record<string, unknown>> = changesOf('held')[1]?.before ?? {};
    // Key-only: every non-key column absent or null.
    expect(before['id']).toBe('held');
    expect(before['title'] ?? null).toBeNull();
    expect(before['status'] ?? null).toBeNull();
    expect(patchesOf('held')).toEqual(['insert:held', 'delete:held']);
  });

  test('a row the window never held, updated while still outside the filter, sends nothing', async () => {
    await sql.query(`UPDATE ${TABLE} SET status = 'archived', title = 'O2' WHERE id = 'outside'`);
    await settle('outside', 1);
    expect(changesOf('outside')).toHaveLength(1);
    expect(patchesOf('outside')).toEqual([]);
  });

  test('and a delete of a row the window never held sends nothing either', async () => {
    await sql.query(`DELETE FROM ${TABLE} WHERE id = 'removed'`);
    await settle('removed', 1);
    expect(changesOf('removed')).toHaveLength(1);
    expect(patchesOf('removed')).toEqual([]);
  });

  test('the first row of a window that was empty arrives with the columns its read selects', async () => {
    const target = registerQuery(
      'freshPosts',
      query({
        input: t.object({ status: t.string }),
        policy: everyone,
        live: true,
        sql: ({ status }) =>
          from<{ id: string; status: string }>(TABLE, async () =>
            (await reader.query(`SELECT id, status FROM ${TABLE} WHERE status = 'fresh'`)).map(
              ([id, rowStatus]) => ({ id: id ?? '', status: rowStatus ?? '' }),
            ),
          )
            .where({ status })
            .orderBy('id')
            .limit(50),
      }),
    );
    registry.register(
      liveQueryDefinition(target, { ctx: ctxOf({ role: 'sync', buildId: 'build-1' }) }),
    );
    const late = new FakeWs();
    const socket = new SyncSocket({
      ws: late,
      id: 's-2',
      clientBuildId: 'build-1',
      serverBuildId: 'build-1',
      actor: userActor({ id: 'bob', orgId: 'o1' }),
    });
    const { frame } = await registry.subscribe({
      socket,
      name: 'freshPosts',
      input: { status: 'fresh' },
    });
    expect(frame).toMatchObject({ type: 'snapshot', rows: [] });

    await sql.query(`INSERT INTO ${TABLE} VALUES ('first', 'o1', 'fresh', 'not selected')`);
    await settle('first', 1);
    // The change itself holds the whole row: what goes out is the read's.
    expect(changesOf('first')[0]?.after).toMatchObject({ title: 'not selected' });
    expect(late.frames).toEqual([
      expect.objectContaining({
        type: 'patch',
        patches: [
          expect.objectContaining({
            op: 'insert',
            index: 0,
            row: { id: 'first', status: 'fresh' },
          }),
        ],
      }),
    ]);
  });
});
