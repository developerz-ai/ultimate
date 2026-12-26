// Single responsibility: the partition function the migrations last wrote, read off their own text.
// The `.snapshot.json` records that a table is partitioned and not which release's function
// maintains it, or for which tables, so an outdated one looked right to `x db gen`.

import { PARTITION_FUNCTION, PARTITION_LOCKDOWN } from './partition-function';
import { identifier } from './sql';
import { blockLabel, isWord, nameOf, pastComments, tokensOf } from './sql-tokens';
import { statementsOf } from './statement-split';

/** The statement past its leading comments, on `\n` whatever the checkout's line ending is. */
const bare = (statement: string): string =>
  `${pastComments(statement.replaceAll('\r\n', '\n')).replace(/;$/, '')};`;

/** As `x db gen` opens it, and nobody else: one written by hand under its name is not the one there. */
const CREATES = `create or replace function ${identifier(PARTITION_FUNCTION).text}(`;

/** In any spelling. The name is the framework's, so whichever goes, the next `x db gen` writes it again. */
function drops(statement: string): boolean {
  const words = tokensOf(statement);
  return (
    isWord(words[0], 'drop') &&
    (isWord(words[1], 'function') || isWord(words[1], 'routine')) &&
    words.some((word) => nameOf(word) === PARTITION_FUNCTION)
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
