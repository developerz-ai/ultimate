// Single responsibility: the partition function the migrations last wrote, read off their own text.
// The `.snapshot.json` records that a table is partitioned and not which release's function
// maintains it, or for which tables, so an outdated one looked right to `x db gen`.

import { PARTITION_FUNCTION } from './partition-function';
import { statementsOf } from './statement-split';

/** The statement past its leading comments, on `\n` whatever the checkout's line ending is. */
const bare = (statement: string): string =>
  statement
    .replaceAll('\r\n', '\n')
    .replace(/^(?:\s*--[^\n]*(?:\n|$)|\s*\/\*[\s\S]*?\*\/)*/, '')
    .trim()
    .replace(/;$/, '');

/** In any spelling Postgres takes: quoted or not, with a schema or not. */
const CREATES = new RegExp(
  `^create (?:or replace )?function (?:(?:"[^"]+"|[\\w$]+)\\.)?"?${PARTITION_FUNCTION}"?\\s*\\(`,
  'i',
);
const LOCKS = new RegExp(`^do \\$[\\s\\S]*"${PARTITION_FUNCTION}"`, 'i');

/**
 * The last function written and what followed it, in the migrations' apply order. `declaredSchema`
 * adds it to the newest snapshot, as it adds `tenantPolicies`. `undefined`: no migration has one.
 */
export function partitionSetupIn(
  migrations: readonly { readonly up: string }[],
): readonly string[] | undefined {
  let setup: readonly string[] | undefined;
  for (const { up } of migrations) {
    if (!up.includes(PARTITION_FUNCTION)) continue;
    for (const statement of statementsOf(up).map(bare)) {
      if (CREATES.test(statement)) setup = [`${statement};`];
      else if (setup !== undefined && LOCKS.test(statement)) setup = [...setup, `${statement};`];
    }
  }
  return setup;
}

/** Compared whole: one word more is another function. */
export const sameSetup = (written: readonly string[], wanted: readonly string[]): boolean =>
  written.length === wanted.length && written.every((statement, at) => statement === wanted[at]);
