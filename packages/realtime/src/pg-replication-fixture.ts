// Single responsibility: the one scripted walsender this package's replication tests run against —
// pgoutput message builders, a fake `PgStream` that answers the exact preflight sequence, and the
// `start()` that boots a feed over it. Kept out of the test file so neither outgrows its ceiling.
// Not part of the public API — `index.ts` deliberately does not re-export it.

import { frozenClock } from '@ultimat3/core';
import { entity, entityForTable, money, text } from '@ultimat3/entity';
import type { ChangeEvent } from './changefeed';
import { type PostgresChangeFeed, postgresChangeFeed } from './changefeed';
import { ByteReader, ByteWriter, pgTimestampToEpochMs } from './pg-bytes';
import { errorResponse } from './pg-connection-fixture';
import type { PgStream } from './pg-wire';
import { frame } from './pg-wire';

// ---- pgoutput fixtures ------------------------------------------------------------------------

export const POSTS_OID = 16_384;
export const OTHER_OID = 16_385;
export const TEXT = 25;
export const INT8 = 20;

export interface FixtureColumn {
  readonly name: string;
  readonly key?: boolean;
  /** Type oid, `TEXT` unless a case is specifically about how another type decodes. */
  readonly type?: number;
}

/**
 * `replicaIdentity` is the byte postgres puts in the Relation message — `'f'` FULL, `'d'` DEFAULT,
 * `'i'` index, `'n'` nothing. Defaulted to `'f'` because that is what a live query needs; a test
 * passes `'d'` to produce the key-only `before` tuple the default identity actually sends.
 */
export const relation = (
  oid: number,
  name: string,
  columns: readonly FixtureColumn[],
  replicaIdentity: 'f' | 'd' | 'i' | 'n' = 'f',
): Uint8Array => {
  const writer = new ByteWriter()
    .uint8(0x52)
    .int32(oid)
    .cstring('public')
    .cstring(name)
    .uint8(replicaIdentity.charCodeAt(0))
    .int16(columns.length);
  for (const column of columns) {
    writer
      .uint8(column.key === true ? 1 : 0)
      .cstring(column.name)
      .int32(column.type ?? TEXT)
      .int32(-1);
  }
  return writer.finish();
};

const encoder = new TextEncoder();

/** `'u'` in a tuple: an out-of-line (TOAST) value the UPDATE left alone, sent as no bytes at all. */
export const UNCHANGED_TOAST: unique symbol = Symbol('unchanged-toast');
export type TupleValue = string | null | typeof UNCHANGED_TOAST;

export const tuple = (writer: ByteWriter, values: readonly TupleValue[]): ByteWriter => {
  writer.int16(values.length);
  for (const value of values) {
    if (value === null) writer.uint8(0x6e);
    else if (value === UNCHANGED_TOAST) writer.uint8(0x75);
    // The UTF-8 BYTE count, as Postgres frames it — `value.length` counts UTF-16 units.
    else writer.uint8(0x74).int32(encoder.encode(value).byteLength).utf8(value);
  }
  return writer;
};

export const begin = (commitLsn: bigint, at: bigint, xid: number): Uint8Array =>
  new ByteWriter().uint8(0x42).int64(commitLsn).int64(at).int32(xid).finish();

export const commit = (commitLsn: bigint, endLsn: bigint, at: bigint): Uint8Array =>
  new ByteWriter().uint8(0x43).uint8(0).int64(commitLsn).int64(endLsn).int64(at).finish();

export const insert = (oid: number, values: readonly (string | null)[]): Uint8Array =>
  tuple(new ByteWriter().uint8(0x49).int32(oid).uint8(0x4e), values).finish();

export const update = (
  oid: number,
  before: readonly (string | null)[] | null,
  after: readonly TupleValue[],
): Uint8Array => {
  const writer = new ByteWriter().uint8(0x55).int32(oid);
  if (before !== null) tuple(writer.uint8(0x4f), before);
  return tuple(writer.uint8(0x4e), after).finish();
};

export const remove = (oid: number, before: readonly (string | null)[]): Uint8Array =>
  tuple(new ByteWriter().uint8(0x44).int32(oid).uint8(0x4f), before).finish();

/** `T` — a TRUNCATE of every listed relation, flags 0 (no CASCADE, no RESTART IDENTITY). */
export const truncate = (oids: readonly number[]): Uint8Array => {
  const writer = new ByteWriter().uint8(0x54).int32(oids.length).uint8(0);
  for (const oid of oids) writer.int32(oid);
  return writer.finish();
};

/** `M` — a `pg_logical_emit_message`, as pgoutput frames it outside a streamed transaction. */
export const logicalMessage = (
  prefix: string,
  content: string,
  transactional = true,
): Uint8Array => {
  const bytes = new TextEncoder().encode(content);
  return new ByteWriter()
    .uint8(0x4d)
    .uint8(transactional ? 1 : 0)
    .int64(0n)
    .cstring(prefix)
    .int32(bytes.length)
    .raw(bytes)
    .finish();
};

/** `w` XLogData, wrapped as the `d` CopyData message the walsender sends it in. */
export const xlog = (payload: Uint8Array, walEnd = 0n): Uint8Array =>
  frame(
    'd',
    new ByteWriter().uint8(0x77).int64(walEnd).int64(walEnd).int64(0n).raw(payload).finish(),
  );

export const keepalive = (walEnd: bigint, replyRequested: number): Uint8Array =>
  frame('d', new ByteWriter().uint8(0x6b).int64(walEnd).int64(0n).uint8(replyRequested).finish());

/** `c` CopyDone — the walsender ending the stream politely. It is still the stream ending. */
export const copyDone = (): Uint8Array => frame('c', new Uint8Array(0));

// ---- a scripted walsender ---------------------------------------------------------------------

export const dataRow = (values: readonly (string | null)[]): Uint8Array => {
  const writer = new ByteWriter().int16(values.length);
  for (const value of values) {
    if (value === null) writer.int32(-1);
    else writer.int32(encoder.encode(value).byteLength).utf8(value);
  }
  return frame('D', writer.finish());
};

export const ready = (): Uint8Array => frame('Z', new Uint8Array([0x49]));
export const complete = (): Uint8Array => frame('C', new ByteWriter().cstring('SELECT 1').finish());

export const joined = (...parts: readonly Uint8Array[]): Uint8Array => {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

export interface ServerScript {
  readonly walLevel?: string;
  readonly publicationExists?: boolean;
  /** What `pg_publication_tables` lists for it — the feed's default entity list unless set. */
  readonly publicationTables?: readonly string[];
  /** A statement starting with this answers an ErrorResponse, as a role lacking a privilege. */
  readonly refuse?: string;
  /** `null` = no slot yet, so the feed has to create one. */
  readonly slotPlugin?: string | null;
  /** The slot's `wal_status`; `'lost'` is a slot postgres invalidated. Default `'reserved'`. */
  readonly slotWalStatus?: string;
  /**
   * How many asks the slot stays held by another walsender (`active_pid` set) — a backend still on
   * its way out. Absent is a slot nobody holds. `Infinity` is a genuine second replicator.
   */
  readonly slotHeldFor?: number;
  /** The slot's `confirmed_flush_lsn` as Postgres prints it (`0/6000`). Absent is NULL. */
  readonly slotConfirmed?: string;
  /** Table names `pg_class` reports with `relreplident <> 'f'`. Empty is the healthy answer. */
  readonly partialIdentity?: readonly string[];
  /** Table names `pg_class` reports as not FULL when asked on behalf of a params channel. */
  readonly notFullIdentity?: readonly string[];
}

/**
 * Answers the exact command sequence the feed issues, and records what it sent back — enough to
 * drive the whole preflight and then inject WAL by hand.
 */
export class FakeWalsender implements PgStream {
  readonly queries: string[] = [];
  /** Every standby status update, with whether it asked the walsender to answer at once. */
  readonly standby: { position: bigint; at: number; replyRequested: number }[] = [];
  closed = false;
  // `undefined` is EOF: `PgStream.read()` already returns `Uint8Array | undefined`, so the queue
  // holds it honestly rather than letting `close()` cast one type into the other.
  readonly #chunks: (Uint8Array | undefined)[] = [];
  readonly #script: ServerScript;
  #waiting: ((chunk: Uint8Array | undefined) => void) | null = null;
  #slotAsks = 0;

  constructor(script: ServerScript = {}) {
    this.#script = script;
  }

  push(chunk: Uint8Array | undefined): void {
    const waiter = this.#waiting;
    this.#waiting = null;
    if (waiter === null) this.#chunks.push(chunk);
    else waiter(chunk);
  }

  read(): Promise<Uint8Array | undefined> {
    if (this.#chunks.length > 0) return Promise.resolve(this.#chunks.shift());
    return new Promise((resolve) => {
      this.#waiting = resolve;
    });
  }

  write(bytes: Uint8Array): Promise<void> {
    // The startup packet is untagged, so a leading protocol version is how it is recognised.
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.length >= 8 && view.getInt32(4, false) === 196_608) {
      this.push(joined(frame('R', new ByteWriter().int32(0).finish()), ready()));
      return Promise.resolve();
    }
    const reader = new ByteReader(bytes, 'client');
    const tag = reader.tag();
    reader.int32();
    if (tag === 'Q') this.#answer(reader.cstring());
    if (tag === 'd') this.#recordStandby(reader.rest());
    // What a walsender answers a CopyDone with: its own, the command's completion, ready again.
    if (tag === 'c') this.push(joined(copyDone(), complete(), ready()));
    return Promise.resolve();
  }

  close(): void {
    this.closed = true;
    this.push(undefined);
  }

  #recordStandby(payload: Uint8Array): void {
    const reader = new ByteReader(payload, 'standby');
    if (reader.tag() !== 'r') return;
    const position = reader.int64();
    reader.int64();
    reader.int64();
    const at = pgTimestampToEpochMs(reader.int64());
    const replyRequested = reader.uint8();
    this.standby.push({ position, at, replyRequested });
    // What a real walsender does with `replyRequested = 1` (`ProcessStandbyReplyMessage`): a
    // keepalive back at once, asking nothing in return — the proof the far end is still there.
    if (replyRequested === 1) this.push(keepalive(0n, 0));
  }

  #answer(sql: string): void {
    this.queries.push(sql);
    if (sql.startsWith('START_REPLICATION')) {
      this.push(frame('W', new ByteWriter().uint8(0).int16(0).finish()));
      return;
    }
    if (sql === 'SHOW wal_level') {
      this.push(joined(dataRow([this.#script.walLevel ?? 'logical']), complete(), ready()));
      return;
    }
    if (this.#script.refuse !== undefined && sql.startsWith(this.#script.refuse)) {
      this.push(joined(errorResponse({ C: '42501', M: 'must be owner of table posts' }), ready()));
      return;
    }
    if (sql.includes('pg_publication_tables')) {
      const rows = (this.#script.publicationTables ?? ['posts']).map((name) => dataRow([name]));
      this.push(joined(...rows, complete(), ready()));
      return;
    }
    if (sql.includes('pg_publication')) {
      const rows = this.#script.publicationExists === false ? [] : [dataRow(['1'])];
      this.push(joined(...rows, complete(), ready()));
      return;
    }
    if (sql.includes('pg_partition_tree')) {
      // The create path's question: which partitions below the entities are UNLOGGED. None.
      this.push(joined(complete(), ready()));
      return;
    }
    if (sql === 'SELECT current_user') {
      this.push(joined(dataRow(['replicator']), complete(), ready()));
      return;
    }
    if (sql.includes("relreplident <> 'f'")) {
      const rows = (this.#script.notFullIdentity ?? []).map((name) => dataRow([name]));
      this.push(joined(...rows, complete(), ready()));
      return;
    }
    if (sql.includes('relreplident')) {
      const rows = (this.#script.partialIdentity ?? []).map((name) => dataRow([name]));
      this.push(joined(...rows, complete(), ready()));
      return;
    }
    if (sql.startsWith('SELECT confirmed_flush_lsn')) {
      this.push(joined(dataRow([this.#script.slotConfirmed ?? null]), complete(), ready()));
    } else if (sql.includes('pg_replication_slots')) this.#answerSlot(sql);
    else this.push(joined(dataRow(['ok']), complete(), ready()));
  }

  /** The preflight's slot question and the release polls behind it (`pg-slot-release.ts`). */
  #answerSlot(sql: string): void {
    const held = this.#slotAsks < (this.#script.slotHeldFor ?? 0) ? '4242' : null;
    this.#slotAsks += 1;
    if (sql.includes('pg_sleep')) {
      this.push(joined(dataRow([held, '']), complete(), ready()));
      return;
    }
    const plugin = this.#script.slotPlugin === undefined ? 'pgoutput' : this.#script.slotPlugin;
    const status = this.#script.slotWalStatus ?? 'reserved';
    const rows = plugin === null ? [] : [dataRow([plugin, status, held])];
    this.push(joined(...rows, complete(), ready()));
  }
}

/**
 * A walsender that parks on the `X` Terminate its connection writes on the way out, so a test can
 * hold a stream *mid-close* and race a `stop()` against it. Production's version of that race is a
 * SIGTERM landing on the same tick the walsender dies.
 */
export class ParkingWalsender extends FakeWalsender {
  #release: (() => void) | null = null;
  #arrive: (() => void) | null = null;
  /** Resolves once the goodbye is parked. `release()` lets it finish. */
  readonly parked: Promise<void> = new Promise((resolve) => {
    this.#arrive = resolve;
  });

  override async write(bytes: Uint8Array): Promise<void> {
    if (bytes[0] === 0x58) {
      this.#arrive?.();
      await new Promise<void>((resolve) => {
        this.#release = resolve;
      });
    }
    await super.write(bytes);
  }

  release(): void {
    this.#release?.();
  }
}

/** `d` — the tag on every frontend CopyData, which is what a standby status update travels in. */
const COPY_DATA = 0x64;

/**
 * A walsender whose socket is gone by the time the shutdown reaches it: every frontend `CopyData`
 * — the standby status update `stop()` confirms with, before anything else — rejects. Production's
 * version is a connection reset landing between the last WAL read and the SIGTERM.
 */
export class BrokenWriteWalsender extends FakeWalsender {
  override write(bytes: Uint8Array): Promise<void> {
    // A socket that refuses a write is not a framework fault and not a policy denial, so a
    // non-framework error class is the honest fixture for one.
    if (bytes[0] === COPY_DATA) return Promise.reject(new TypeError('socket is already closed'));
    return super.write(bytes);
  }
}

/** A socket whose `close()` raises — the one way a teardown failure reaches a caller of `start()`. */
export class UncloseableWalsender extends FakeWalsender {
  override close(): void {
    super.close();
    throw new TypeError('socket close failed');
  }
}

export interface FeedOptions {
  readonly entities?: readonly string[];
  readonly statusIntervalMs?: number;
  /** Tables a params channel carries; absent means "whatever the channel registry declares". */
  readonly fullIdentityTables?: readonly string[];
}

/** The feed every test in this package builds — one set of options, over whatever it dials. */
export const feedOver = (
  dial: () => Promise<PgStream>,
  options: FeedOptions = {},
): PostgresChangeFeed =>
  postgresChangeFeed({
    url: 'postgres://replicator:secret@db.test:5432/app',
    slot: 'ultimate_slot',
    publication: 'ultimate_pub',
    entities: options.entities ?? ['posts'],
    clock: frozenClock('2026-08-09T12:00:00.000Z'),
    stream: dial,
    ...(options.statusIntervalMs === undefined
      ? {}
      : { statusIntervalMs: options.statusIntervalMs }),
    ...(options.fullIdentityTables === undefined
      ? {}
      : { fullIdentityTables: options.fullIdentityTables }),
  });

export const POST_COLUMNS: readonly FixtureColumn[] = [
  { name: 'id', key: true },
  { name: 'title' },
  { name: 'org_id' },
  { name: 'price_minor' },
  { name: 'price_currency' },
  // Money is THREE physical columns since `MoneyValue.scale` began to persist. A fixture carrying
  // only two proves the fold against a table shape no `money()` entity produces any more.
  { name: 'price_scale' },
];

export interface Started {
  readonly feed: PostgresChangeFeed;
  readonly server: FakeWalsender;
  readonly events: ChangeEvent[];
  /** Resolves once `count` events have been delivered. */
  settled(count: number): Promise<void>;
}

/**
 * The entity the replicated `posts` table decodes through — the stream decodes by the entity's
 * columns, as a repository read does (`pg-entity-row.ts`). Registered on first use rather than at
 * import, and again after another suite cleared the registry.
 */
export function ensurePostsEntity(): void {
  if (entityForTable('posts') !== undefined) return;
  entity('posts', {
    columns: {
      id: text().collate('C').primaryKey(),
      title: text().nullable(),
      orgId: text(),
      price: money().nullable(),
    },
  });
}

export const start = async (
  options: FeedOptions & { script?: ServerScript; from?: string } = {},
): Promise<Started> => {
  ensurePostsEntity();
  const server = new FakeWalsender(options.script);
  const events: ChangeEvent[] = [];
  // No params channel unless a case says so: the default reads the process-wide channel registry,
  // and what another suite declared there must not decide which statements this one sees.
  const feed = feedOver(() => Promise.resolve(server), { fullIdentityTables: [], ...options });
  await feed.start(
    options.from === undefined
      ? { onChange: (event) => void events.push(event) }
      : { from: options.from, onChange: (event) => void events.push(event) },
  );
  return {
    feed,
    server,
    events,
    // Nothing here is real I/O, so draining the microtask queue is a deterministic "let the pump
    // finish" — including the commit that follows the last row.
    settled: async (count) => {
      for (let tick = 0; tick < 200 && events.length < count; tick += 1) await Promise.resolve();
      for (let tick = 0; tick < 50; tick += 1) await Promise.resolve();
    },
  };
};
