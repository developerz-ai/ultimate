// Single responsibility: the partition function the migrations last wrote, read off their own text.
// The `.snapshot.json` records that a table is partitioned and not which release's function
// maintains it, or for which tables, so an outdated one looked right to `x db gen`.

import {
  PARTITION_FUNCTION,
  PARTITION_FUNCTION_RETIRED_SQL,
  PARTITION_LOCKDOWN,
  PARTITION_SIGNATURE,
} from './partition-function';
import {
  blockLabel,
  isWord,
  itemsOf,
  nameOf,
  pastComments,
  qualifiedNameAt,
  tokensOf,
} from './sql-tokens';
import { statementsOf } from './statement-split';

/** The statement past its leading comments, on `\n` whatever the checkout's line ending is. */
const bare = (statement: string): string =>
  pastComments(statement.replaceAll('\r\n', '\n')).replace(/;$/, '');

const ALIASES: ReadonlyMap<string, string> = new Map([
  ['int', 'integer'],
  ['int4', 'integer'],
  ['int8', 'bigint'],
]);

/** The type of one argument, its name and its default gone. One in a schema of its own keeps that. */
function typeOf(argument: readonly string[]): string {
  const end = argument.findIndex((token) => isWord(token, 'default') || /^[:=]$/.test(token));
  const words = argument.slice(0, end === -1 ? undefined : end);
  if (words.slice(-4).join(' ').toLowerCase() === 'timestamp with time zone') return 'timestamptz';
  const type = nameOf(words.at(-1) ?? '');
  const schema = words.at(-2) === '.' ? nameOf(words.at(-3) ?? '') : 'pg_catalog';
  return schema === 'pg_catalog' ? (ALIASES.get(type) ?? type) : `${schema}.${type}`;
}

/** The types of the list that opens at `open`, as `create`, `drop` and `PARTITION_SIGNATURE` spell them, in one. */
function typesAt(tokens: readonly string[], open: number): string {
  let depth = 0;
  const close = tokens.findIndex((token, at) => {
    if (at >= open && token === '(') depth += 1;
    if (at >= open && token === ')') depth -= 1;
    return at >= open && depth === 0;
  });
  return itemsOf(tokens.slice(open + 1, close === -1 ? undefined : close))
    .map(typeOf)
    .join(', ');
}

const typesIn = (sql: string): string => {
  const tokens = tokensOf(sql);
  return typesAt(tokens, tokens.indexOf('('));
};
const TODAYS = typesIn(PARTITION_SIGNATURE);
/** The function's own two, today's and the one before `since`: another list is another function. */
const OURS: ReadonlySet<string> = new Set([TODAYS, typesIn(PARTITION_FUNCTION_RETIRED_SQL)]);

interface Touch {
  readonly creates: boolean;
  /** `null`: a `drop` that names no list, so whichever there is. */
  readonly argTypes: string | null;
}

/**
 * Each of ours a statement creates or drops, by its argument types: one `drop` may name both. The
 * generator names no schema, and `public` is the one that then means; in any other it is somebody's own.
 */
function touchedBy(statement: string): readonly Touch[] {
  const tokens = tokensOf(statement);
  const creates = isWord(tokens[0], 'create');
  if (!creates && !isWord(tokens[0], 'drop')) return [];
  const kind = isWord(tokens[1], 'or') ? 3 : 1;
  if (!isWord(tokens[kind], 'function') && !isWord(tokens[kind], 'routine')) return [];
  const rest = tokens.slice(isWord(tokens[kind + 1], 'if') ? kind + 3 : kind + 1);
  return (creates ? [rest] : itemsOf(rest)).flatMap((item): readonly Touch[] => {
    const named = qualifiedNameAt(item, 0);
    if (named?.name !== PARTITION_FUNCTION || (named.schema ?? 'public') !== 'public') return [];
    if (item[named.next] !== '(') return creates ? [] : [{ creates, argTypes: null }];
    const argTypes = typesAt(item, named.next);
    return OURS.has(argTypes) ? [{ creates, argTypes }] : [];
  });
}

/**
 * The last function written and what followed it, in the migrations' apply order. `declaredSchema`
 * adds it to the newest snapshot, as it adds `tenantPolicies`. Nothing in it: a migration dropped
 * the last one. `undefined`: no migration has one.
 */
export function partitionSetupIn(
  migrations: readonly { readonly up: string }[],
): readonly string[] | undefined {
  let held: { readonly argTypes: string; readonly setup: readonly string[] } | undefined;
  let dropped = false;
  for (const { up } of migrations) {
    if (!up.toLowerCase().includes(PARTITION_FUNCTION)) continue;
    for (const statement of statementsOf(up).map(bare)) {
      for (const { creates, argTypes } of touchedBy(statement)) {
        if (creates && argTypes !== null) {
          held = { argTypes, setup: [`${statement};`] };
        } else if (held !== undefined && (argTypes === null || argTypes === held.argTypes)) {
          held = undefined;
          dropped = true;
        }
      }
      if (held !== undefined && blockLabel(statement) === PARTITION_LOCKDOWN) {
        held = { ...held, setup: [...held.setup, `${statement};`] };
      }
    }
  }
  return held?.setup ?? (dropped ? [] : undefined);
}

/** Whether `written` has today's argument list, so `create or replace` puts it back in place. */
export const sameArguments = (written: readonly string[]): boolean =>
  touchedBy(written[0] ?? '')[0]?.argTypes === TODAYS;

/** Compared whole: one word more is another function. */
export const sameSetup = (written: readonly string[], wanted: readonly string[]): boolean =>
  written.length === wanted.length && written.every((statement, at) => statement === wanted[at]);
