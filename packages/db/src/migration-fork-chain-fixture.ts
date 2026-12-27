// TEST-ONLY. A chain of a base and two branches from one seed, each branch valid on its own, with the
// sidecar each migration would have written, and what Postgres says of the whole of it.

import type { SchemaDescription, TableDescription } from './introspect';
import { step } from './migration-fork-fixture';
import type { Oracle } from './migration-fork-oracle-fixture';
import { type Random, randomOf, statementFor } from './migration-fork-seeds-fixture';
import type { Migration } from './migration-ledger';
import { nameOf, qualifiedNameAt, spelledAlike, tokensOf } from './sql-tokens';

/** Where a replay stops, and what Postgres says there. */
export interface Stop {
  readonly id: string;
  readonly statement: string;
  readonly refusal: string;
}

export interface Chain {
  readonly migrations: readonly Migration[];
  /** The one branch alone, a chain with no fork. */
  readonly linear: readonly Migration[];
  readonly stop: Stop | undefined;
  /** What the replay leaves; of one that stops, what it had by then. */
  readonly result: SchemaDescription;
}

/** One in each schema that no statement names, so that a sidecar speaks of both at any time. */
const ANCHORS = ['create table app.anchor (id text)', 'create table public.anchor (id text)'];

async function drawn(
  oracle: Oracle,
  random: Random,
  wanted: number,
  isBase: boolean,
): Promise<readonly string[]> {
  const kept: string[] = isBase ? [...ANCHORS] : [];
  for (const statement of kept) await oracle.run(statement);
  let standing = await oracle.standing();
  // Names that Postgres gave: beside another branch it gives others, and the next statement does not know.
  const given = new Set<string>();
  const isGiven = (statement: string): boolean =>
    tokensOf(statement).some((token) => given.has(nameOf(token)));
  const enough = kept.length + wanted;
  for (let tries = 0; kept.length < enough && tries < wanted * 6; tries += 1) {
    const statement = statementFor(random, standing, isBase);
    if (isGiven(statement) || (await oracle.run(statement)) !== undefined) continue;
    const before = new Set(standing.map(({ name }) => name));
    const was = JSON.stringify(standing);
    standing = await oracle.standing();
    // One that asks and makes nothing may make it beside another branch: no sidecar describes that.
    const mayMake = /\b(?:create|add)\b.* if |\bif .* add /.test(statement);
    if (!isBase && mayMake && JSON.stringify(standing) === was) continue;
    kept.push(statement);
    if (!/^create (?:unique )?index on /.test(statement) || isBase) continue;
    for (const { name } of standing) if (!before.has(name)) given.add(name);
  }
  return kept;
}

const upOf = (statements: readonly string[]): string =>
  statements.map((each) => `${each};`).join('\n');

export async function chainOf(oracle: Oracle, seed: number): Promise<Chain> {
  const random = randomOf(seed);
  const upTo = (most: number): number => 1 + Math.floor(random() * most);
  const next = async (id: string, most: number) => {
    const statements = await drawn(oracle, random, upTo(most), id === '1_base');
    return { statements, migration: step(id, upOf(statements), await oracle.sidecar()) };
  };
  return oracle.within(async () => {
    const base = await next('1_base', 6);
    const isLong = random() < 0.4;
    const left = await oracle.within(async () => {
      const first = await next('2_left', 3);
      return isLong ? [first, await next(random() < 0.5 ? '2_left_too' : '4_left', 2)] : [first];
    });
    const right = await oracle.within(() => next('3_right', 3));
    const parts = [...left, right].sort((a, b) => (a.migration.id < b.migration.id ? -1 : 1));
    const { stop, result } = await oracle.within(async () => {
      const stopped = await firstStop(oracle, parts);
      return { stop: stopped, result: await oracle.sidecar() };
    });
    return {
      migrations: [base, ...parts].map((each) => each.migration),
      linear: [base, ...left].map((each) => each.migration),
      stop,
      result,
    };
  });
}

async function firstStop(
  oracle: Oracle,
  parts: readonly { readonly statements: readonly string[]; readonly migration: Migration }[],
): Promise<Stop | undefined> {
  for (const { statements, migration } of parts) {
    for (const statement of statements) {
      const refusal = await oracle.run(statement);
      if (refusal !== undefined) return { id: migration.id, statement, refusal };
    }
  }
  return undefined;
}

const sorted = <T>(items: readonly T[], by: (item: T) => string): readonly T[] =>
  [...items].sort((a, b) => (by(a) < by(b) ? -1 : by(a) > by(b) ? 1 : 0));

const tableIn = (table: TableDescription) => ({
  name: `${table.schema}.${table.name}`,
  columns: sorted(table.columns, (each) => each.name).map(({ name, dataType, nullable }) =>
    [name, dataType, nullable ? 'null' : 'not null'].join(' '),
  ),
  primaryKey: table.primaryKey,
  indexes: sorted(table.indexes, (each) => each.name).map(({ name, columns, unique, primary }) =>
    [name, `(${columns})`, unique ? 'unique' : '', primary ? 'primary' : ''].join(' ').trim(),
  ),
  checks: sorted(table.checks ?? [], (each) => each.name).map(
    ({ name, expression }) => `${name} ${spelledAlike(expression)}`,
  ),
  foreignKeys: sorted(table.foreignKeys, (each) => each.name).map(
    ({ name, columns, referencedTable, referencedColumns, onDelete }) =>
      `${name} (${columns}) ${referencedTable} (${referencedColumns}) ${onDelete ?? ''}`.trim(),
  ),
});

/** What a view is, with the schema a bare name is in, and what it reads: apart, since that may not count. */
const viewIn = (create: string) => {
  const at = qualifiedNameAt(tokensOf(create.replace(/^.*?\bview\b/is, '')), 0);
  return {
    name: `${at?.schema ?? 'public'}.${at?.name}`,
    body: spelledAlike(create.replace(/^.*?\bas\b/is, '')),
  };
};

/**
 * A snapshot as the two sides of the comparison have it: in one order, and without how a thing is
 * spelled. What a view reads counts where nothing was renamed: Postgres rewrites its text then, and the
 * detector believes the newest sidecar for it.
 */
export const compared = (described: SchemaDescription, isRenamed = false) => ({
  tables: sorted(described.tables.map(tableIn), (each) => each.name),
  views: sorted(
    (described.views ?? []).map(({ create: [create = '', ...indexes], materialized }) => ({
      ...viewIn(create),
      ...(isRenamed ? { body: '' } : {}),
      materialized: materialized === true,
      indexes: indexes.map((each) => spelledAlike(each)).sort(),
    })),
    (each) => each.name,
  ),
});

export const isRenaming = (migrations: readonly Migration[]): boolean =>
  migrations.some(({ up }) => /\brename\b/i.test(up));

/** The chain as one can paste it. */
export const printed = (migrations: readonly Migration[]): string =>
  migrations.map(({ id, up }) => `-- ${id}\n${up}`).join('\n');
