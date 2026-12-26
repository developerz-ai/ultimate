// Single responsibility: the partition function the migrations last wrote, read off their own text.
// The `.snapshot.json` records that a table is partitioned and not which release's function
// maintains it, or for which tables, so an outdated one looked right to `x db gen`.

import { PARTITION_FUNCTION, PARTITION_LOCKDOWN, PARTITION_SIGNATURE } from './partition-function';
import { identifier } from './sql';
import { blockLabel, isWord, itemsOf, nameOf, pastComments, tokensOf } from './sql-tokens';
import { statementsOf } from './statement-split';

/** The statement past its leading comments, on `\n` whatever the checkout's line ending is. */
const bare = (statement: string): string =>
  `${pastComments(statement.replaceAll('\r\n', '\n')).replace(/;$/, '')};`;

/** As `x db gen` opens it, and nobody else: one written by hand under its name is not the one there. */
const CREATES = `create or replace function ${identifier(PARTITION_FUNCTION).text}(`;

/** A name and its argument types as Postgres reads them, whatever the case, the quotes and the spaces. */
const spelled = (words: readonly string[]): string =>
  words.map(nameOf).join(' ').replaceAll('timestamp with time zone', 'timestamptz');
const OURS: readonly string[] = [spelled(tokensOf(PARTITION_SIGNATURE)), PARTITION_FUNCTION];

/**
 * Whether it drops that very function: by its name alone, or with its argument types, in whatever
 * schema. The one it is in is recorded nowhere, and one written once more is the same function.
 */
function drops(statement: string): boolean {
  const words = tokensOf(statement);
  if (
    !isWord(words[0], 'drop') ||
    !['function', 'routine'].some((each) => isWord(words[1], each))
  ) {
    return false;
  }
  return itemsOf(words.slice(isWord(words[2], 'if') ? 4 : 2)).some((item) =>
    OURS.includes(
      spelled(item)
        .replace(/^.* \. /, '')
        .replace(/(?: cascade| restrict)? ;$/, ''),
    ),
  );
}

/**
 * The last function written and its lockdown, in the migrations' apply order. `declaredSchema` adds
 * them to the newest snapshot, as it adds `tenantPolicies`. Nothing in it: a migration dropped the
 * function. `undefined`: no migration has one, though it may have an earlier release's.
 */
export function partitionSetupIn(
  migrations: readonly { readonly up: string }[],
): readonly string[] | undefined {
  let held: readonly string[] | undefined;
  for (const { up } of migrations) {
    if (!up.toLowerCase().includes(PARTITION_FUNCTION)) continue;
    for (const statement of statementsOf(up).map(bare)) {
      if (statement.startsWith(CREATES)) held = [statement];
      else if (held !== undefined && drops(statement)) held = [];
      else if (held?.length === 1 && blockLabel(statement) === PARTITION_LOCKDOWN) {
        held = [...held, statement];
      }
    }
  }
  return held;
}

/** Compared whole: one word more is another function. */
export const sameSetup = (written: readonly string[], wanted: readonly string[]): boolean =>
  written.length === wanted.length && written.every((statement, at) => statement === wanted[at]);
