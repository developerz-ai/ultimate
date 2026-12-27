// TEST-ONLY. What Postgres says of a migration chain: what one leaves, read as the sidecar a migration
// writes, and whether its statements run at all. A database of its own, each chain rolled back.

import { probeDatabaseName, sweepProbeDatabases } from '@ultimat3/core';
import { type PostgresClient, postgresClient } from './client';
import { dbExecutor } from './db-executor';
import type { SchemaDescription, TableDescription } from './introspect';
import { type IndexKeyRow, indexesOf, indexRows } from './introspect-index';
import type { Standing } from './migration-fork-seeds-fixture';
import { raw } from './sql';
import { qualifiedNameAt, tokensOf } from './sql-tokens';

/** Two, so that a table of one may have the name of one in the other. */
export const SCHEMAS = ['public', 'app'] as const;

export interface Oracle {
  /** Runs `statement`, and answers what Postgres refused it for. The transaction goes on. */
  readonly run: (statement: string) => Promise<string | undefined>;
  /** `during` in a transaction that is rolled back. */
  readonly within: <T>(during: () => Promise<T>) => Promise<T>;
  /** What stands now, as the sidecar of the migration that ran last. */
  readonly sidecar: () => Promise<SchemaDescription>;
  readonly standing: () => Promise<readonly Standing[]>;
  readonly close: () => Promise<void>;
}

const RELATIONS = `
  select n.nspname as schema, c.relname as name, c.relkind as kind,
    coalesce((select array_agg(a.attname::text order by a.attnum) from pg_attribute a
      where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped), '{}') as columns,
    coalesce((select array_agg(k.conname::text order by k.conname) from pg_constraint k
      where k.conrelid = c.oid and k.contype <> 'n'), '{}') as constraints
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname in ('public', 'app') and c.relkind in ('r', 'i', 'v', 'm')
    and c.relname <> 'anchor'
  order by 1, 2`;

const TABLES = `
  select n.nspname as schema, c.relname as name,
    coalesce((select json_agg(json_build_object('name', a.attname, 'dataType',
        format_type(a.atttypid, a.atttypmod), 'nullable', not a.attnotnull, 'default', null,
        'position', a.attnum) order by a.attnum)
      from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped), '[]')
      as columns,
    coalesce((select json_agg(a.attname order by k.ord) from pg_index i
      cross join lateral unnest(i.indkey::smallint[]) with ordinality as k(attnum, ord)
      join pg_attribute a on a.attrelid = c.oid and a.attnum = k.attnum
      where i.indrelid = c.oid and i.indisprimary and k.ord <= i.indnkeyatts), '[]') as "primaryKey",
    coalesce((select json_agg(json_build_object('name', k.conname, 'columns',
        (select json_agg(a.attname order by u.ord)
          from unnest(k.conkey) with ordinality as u(attnum, ord)
          join pg_attribute a on a.attrelid = c.oid and a.attnum = u.attnum),
        'referencedTable', k.confrelid::regclass::text, 'referencedColumns',
        (select json_agg(a.attname order by u.ord)
          from unnest(k.confkey) with ordinality as u(attnum, ord)
          join pg_attribute a on a.attrelid = k.confrelid and a.attnum = u.attnum),
        'onDelete', case k.confdeltype when 'c' then 'cascade' when 'n' then 'set null'
          when 'r' then 'restrict' when 'd' then 'set default' end) order by k.conname)
      from pg_constraint k where k.conrelid = c.oid and k.contype = 'f'), '[]') as "foreignKeys",
    coalesce((select json_agg(json_build_object('name', k.conname, 'expression',
        regexp_replace(pg_get_constraintdef(k.oid), '^CHECK \\((.*)\\)$', '\\1')) order by k.conname)
      from pg_constraint k where k.conrelid = c.oid and k.contype = 'c'), '[]') as checks
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname in ('public', 'app') and c.relkind = 'r'
  order by 1, 2`;

const VIEWS = `
  select n.nspname as schema, c.relname as name, c.relkind = 'm' as materialized,
    pg_get_viewdef(c.oid) as body,
    coalesce((select array_agg(pg_get_indexdef(i.indexrelid) order by i.indexrelid::regclass::text)
      from pg_index i where i.indrelid = c.oid), '{}') as indexes
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname in ('public', 'app') and c.relkind in ('v', 'm')
  order by 1, 2`;

type TableRow = Omit<TableDescription, 'indexes' | 'checks'> & {
  readonly checks: NonNullable<TableDescription['checks']>;
};
type ViewRow = {
  readonly schema: string;
  readonly name: string;
  readonly materialized: boolean;
  readonly body: string;
  readonly indexes: readonly string[];
};

/**
 * The indexes as `introspectSchema` reads them. The rest by one query a chain can be read with a
 * hundred times, with what a sidecar has and a catalog reading leaves out: a predicate, a view.
 */
async function sidecarOf(client: PostgresClient): Promise<SchemaDescription> {
  const rows = new Map<string, readonly IndexKeyRow[]>();
  for (const schema of SCHEMAS) rows.set(schema, await indexRows(client, schema));
  const tables = (await client.query<TableRow>(raw(TABLES))).map(
    ({ checks, foreignKeys, ...table }): TableDescription => ({
      ...table,
      foreignKeys: foreignKeys.map((key) => ({
        ...key,
        referencedTable: qualifiedNameAt(tokensOf(key.referencedTable), 0)?.name ?? '',
      })),
      indexes: indexesOf(rows.get(table.schema) ?? [], table.name),
      ...(checks.length === 0 ? {} : { checks }),
    }),
  );
  const views = await client.query<ViewRow>(raw(VIEWS));
  if (views.length === 0) return { tables };
  return {
    tables,
    views: views.map(({ schema, name, materialized, body, indexes }) => ({
      name,
      ...(materialized ? { materialized: true as const } : {}),
      create: [
        `create ${materialized ? 'materialized ' : ''}view "${schema}"."${name}" as ${body}`,
        ...indexes.map((index) => `${index};`),
      ],
    })),
  };
}

/** The SQLSTATE and what Postgres said, off the error of the framework's client. */
const refusalOf = (error: unknown): string => {
  const said = error instanceof Error ? error.message : String(error);
  const [, code = '', rest = said] = /\[SQLSTATE (\w+)\]\s*(.*)/s.exec(said) ?? [];
  return `${code} ${rest}`.trim();
};

export async function openOracle(url: string): Promise<Oracle> {
  const name = probeDatabaseName('x_fork_oracle');
  const admin = postgresClient({ url, role: 'migrate', profile: { max: 1 } });
  const parsed = new URL(url);
  parsed.pathname = `/${name}`;
  const client = postgresClient({ url: parsed.toString(), role: 'migrate', profile: { max: 1 } });
  const says = async (statement: string): Promise<void> => {
    await client.execute(raw(statement));
  };
  const close = async (): Promise<void> => {
    await client.close();
    await admin.execute(raw(`drop database if exists ${name} with (force)`));
    await admin.close();
  };
  try {
    await sweepProbeDatabases(
      dbExecutor(() => admin),
      name,
    );
    await admin.execute(raw(`create database ${name}`));
    await says('create schema app');
    await says('set client_min_messages = error');
  } catch (error) {
    await close();
    throw error;
  }
  let depth = 0;
  return {
    run: async (statement) => {
      await says('savepoint one');
      try {
        await says(statement);
        await says('release savepoint one');
        return undefined;
      } catch (error) {
        await says('rollback to savepoint one');
        return refusalOf(error);
      }
    },
    within: async (during) => {
      depth += 1;
      const at = `within_${depth}`;
      await says(depth === 1 ? 'begin' : `savepoint ${at}`);
      try {
        return await during();
      } finally {
        await says(depth === 1 ? 'rollback' : `rollback to savepoint ${at}`);
        depth -= 1;
      }
    },
    sidecar: () => sidecarOf(client),
    standing: () => client.query<Standing>(raw(RELATIONS)),
    close,
  };
}
