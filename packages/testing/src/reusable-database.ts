// One database per test WORKER, reset between files — instead of one booted per test file.
//
// Booting an embedded Postgres (PGlite) from a migrated template costs 2.4-7 s of CPU on a
// 12-core box (measured, 64 MB template: 2.7-7.2 s cold, 2.4-2.9 s with the WASM module and fs
// bundle already compiled — the untar and the postgres start are the cost, not the compile). A
// suite that boots one per file pays that in every file: one adopter's unit tier has 236 such
// files, ~700 s of CPU, which is most of its wall time at any width.
//
// Since 22.7 a worker runs many files in one process (no `--isolate`), so the database can outlive
// a file. `reusableDatabase(open)` opens it ONCE per worker, snapshots every table's rows and every
// sequence right after (the migrated template: reference data, seeded rows), and on each later
// acquire puts the data back to exactly that: TRUNCATE every table that holds a row, re-insert the
// snapshot, reset the sequences — with triggers off for the duration (`session_replication_role =
// replica`), so an insert-only guard on an evidence table does not refuse the reset the way it
// refuses a test.
//
// A FIXED NUMBER OF STATEMENTS, whatever the schema's size, and in a restore one insert more for each
// table the TEMPLATE holds rows in: a table only a test filled is emptied with the rest. Asked table
// by table, the snapshot cost more than the boot it follows: 1.7 s of CPU and 90 statements over a
// fresh scaffold's 44 tables, beside a 1.1 s boot, once per test process; and truncating all 44 cost
// every file 0.12-0.29 s (measured 2026-12-24, PGlite 0.5.17). `reusable-database.test.ts` pins the
// counts.
//
// What it does NOT undo: DDL a test ran (a table it created stays; one it dropped stays gone). A
// test that changes the schema opens its own database.

import type { DbClient } from '@ultimat3/db';
import { literal, raw, sql } from '@ultimat3/db';

interface TableSnapshot {
  readonly table: string;
  /** The insertable columns as SQL writes them — generated ones are recomputed, never written. */
  readonly columns: string;
  /** The rows as JSON text. */
  readonly rows: string;
}

/** A sequence as its own relation holds it: the pair `setval` takes back, exactly. */
interface SequenceSnapshot {
  readonly sequence: string;
  readonly lastValue: string;
  readonly isCalled: boolean;
}

export interface DatabaseSnapshot {
  /** The tables that held a row; every other one was empty. */
  readonly tables: readonly TableSnapshot[];
  readonly sequences: readonly SequenceSnapshot[];
}

const named = (name: string): string => `public."${name.replaceAll('"', '""')}"`;
const regclass = (name: string): string => `${literal(named(name)).text}::regclass`;

/**
 * `expression` over every name, in ONE statement: a row each, by the name's position. `values`,
 * never `union all`, which nests one level per table and exhausts the server's stack on a wide schema.
 */
async function each<R>(
  client: DbClient,
  names: readonly string[],
  expression: (name: string) => string,
): Promise<readonly { readonly name: string; readonly value: R }[]> {
  if (names.length === 0) return [];
  const rows = names.map((name, at) => `(${String(at)}, (${expression(name)}))`).join(', ');
  const found = await client.query<{ at: number; value: R }>(
    raw(`select v.at, v.value from (values ${rows}) as v(at, value) order by v.at`),
  );
  return found.map(({ at, value }) => ({ name: names[at] as string, value }));
}

/**
 * Every public table and whether its file holds anything, by its SIZE: asking each table for a row
 * plans and opens it and its indexes, three times the CPU on the first ask (373 ms, not 132, over
 * 65 tables). A size with no live row (all deleted) is a table to empty, never one missed; a
 * partitioned parent has no file of its own.
 */
const publicTables = (
  client: DbClient,
): Promise<readonly { readonly name: string; readonly filled: boolean }[]> =>
  client.query(
    sql`select relname::text as name, pg_relation_size(oid) > 0 as filled from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' order by relname`,
  );

/** Every public sequence's position, read off the sequence itself: `pg_sequences` hides an uncalled one's. */
async function sequencePositions(client: DbClient): Promise<readonly SequenceSnapshot[]> {
  const names = await client.query<{ name: string }>(
    sql`select relname::text as name from pg_class where relnamespace = 'public'::regnamespace and relkind = 'S' order by relname`,
  );
  const found = await each<string>(
    client,
    names.map(({ name }) => name),
    (name) => `select last_value::text || ' ' || is_called::text from ${named(name)}`,
  );
  return found.map(({ name, value }) => {
    const [lastValue = '1', isCalled] = value.split(' ');
    return { sequence: name, lastValue, isCalled: isCalled === 'true' };
  });
}

/** Every public table's rows and every public sequence's position, as they are now. */
export async function snapshotDatabase(client: DbClient): Promise<DatabaseSnapshot> {
  const filled = (await publicTables(client)).filter((table) => table.filled);
  const names = filled.map(({ name }) => name);
  // `only`: rows an inheriting table holds are that table's own, and are kept there. `t.*` is the row
  // always; a bare `t` is the column of that name in a table that has one.
  const rows = await each<string | null>(
    client,
    names,
    (name) => `select json_agg(t.*)::text from only ${named(name)} t`,
  );
  const columns = await each<string>(
    client,
    names,
    (name) =>
      `select string_agg(quote_ident(attname), ', ' order by attnum) from pg_attribute where attrelid = ${regclass(name)} and attnum > 0 and not attisdropped and attgenerated = ''`,
  );
  return {
    tables: rows.flatMap(({ name, value }, at) =>
      value === null ? [] : [{ table: name, columns: columns[at]?.value ?? '', rows: value }],
    ),
    sequences: await sequencePositions(client),
  };
}

/** Put every table's rows and every sequence back to `snapshot`. Triggers are off meanwhile. */
export async function restoreDatabase(client: DbClient, snapshot: DatabaseSnapshot): Promise<void> {
  const current = await publicTables(client);
  const filled = current.filter((table) => table.filled).map(({ name }) => named(name));
  await client.execute(raw('set session_replication_role = replica'));
  try {
    if (filled.length > 0) {
      await client.execute(raw(`truncate ${filled.join(', ')} restart identity cascade`));
    }
    for (const table of snapshot.tables) {
      if (!current.some(({ name }) => name === table.table)) continue;
      const columns = raw(table.columns);
      const target = raw(named(table.table));
      await client.execute(
        sql`insert into ${target} (${columns}) overriding system value select ${columns} from json_populate_recordset(null::${target}, ${table.rows}::json)`,
      );
    }
    await restoreSequences(client, snapshot);
  } finally {
    await client.execute(raw('set session_replication_role = origin'));
  }
}

/** Every sequence that moved, back where the snapshot has it; one the snapshot never saw stays. */
async function restoreSequences(client: DbClient, snapshot: DatabaseSnapshot): Promise<void> {
  const now = new Map((await sequencePositions(client)).map((one) => [one.sequence, one]));
  const moved = snapshot.sequences.filter(({ sequence, lastValue, isCalled }) => {
    const at = now.get(sequence);
    return at !== undefined && (at.lastValue !== lastValue || at.isCalled !== isCalled);
  });
  const back = new Map(moved.map((one) => [one.sequence, one]));
  await each<string>(client, [...back.keys()], (name) => {
    const one = back.get(name) as SequenceSnapshot;
    return `select setval(${regclass(name)}, ${one.lastValue}, ${String(one.isCalled)})::text`;
  });
}

/**
 * `acquire()` answers the same client for the life of the worker process, with its data reset to
 * what it held right after `open()`. The first call opens and snapshots; each later one restores.
 * Never close what it hands out — the worker's exit does.
 */
export function reusableDatabase<C extends DbClient>(open: () => Promise<C>): () => Promise<C> {
  let opened: Promise<{ client: C; snapshot: DatabaseSnapshot }> | undefined;
  let first = true;
  return async () => {
    opened ??= (async () => {
      const client = await open();
      return { client, snapshot: await snapshotDatabase(client) };
    })();
    const { client, snapshot } = await opened;
    if (first) first = false;
    else await restoreDatabase(client, snapshot);
    return client;
  };
}
