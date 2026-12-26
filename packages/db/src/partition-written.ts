// Single responsibility: the partition function the migrations last wrote, read off their own text.
// The `.snapshot.json` records that a table is partitioned and not which release's function
// maintains it, or for which tables, so an outdated one looked right to `x db gen`.

import {
  PARTITION_FUNCTION,
  PARTITION_FUNCTION_RETIRED_SQL,
  PARTITION_LOCKDOWN,
  PARTITION_SIGNATURE,
} from './partition-function';
import { statementsOf } from './statement-split';

/** The statement past its leading comments, on `\n` whatever the checkout's line ending is. */
const bare = (statement: string): string =>
  statement
    .replaceAll('\r\n', '\n')
    .replace(/^(?:\s*--[^\n]*(?:\n|$)|\s*\/\*[\s\S]*?\*\/)*/, '')
    .trim()
    .replace(/;$/, '');

/** `text` at its commas, parentheses closed, up to the one that closes what it began inside. */
function listed(text: string): readonly string[] {
  const items = [''];
  let depth = 0;
  for (const char of text) {
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (depth < 0) break;
    if (char === ',' && depth === 0) items.push('');
    else items.push(`${items.pop()}${char}`);
  }
  return items;
}

const ALIASES: ReadonlyMap<string, string> = new Map([
  ['int', 'integer'],
  ['int4', 'integer'],
  ['int8', 'bigint'],
]);

/** The types of an argument list, as `create`, `drop` and `PARTITION_SIGNATURE` spell them, in one. */
const typesOf = (args: string): string =>
  listed(args)
    .map((arg) => {
      const typed = arg.toLowerCase().replace(/(?:\bdefault\b|:?=)[\s\S]*$/, '');
      const type = typed.replace(/\btimestamp\s+with\s+time\s+zone\b/, 'timestamptz').trim();
      const word = /(?:^|[\s."])([\w$]+)"?$/.exec(type)?.[1] ?? type;
      return ALIASES.get(word) ?? word;
    })
    .join(', ');

const typesIn = (sql: string): string => typesOf(sql.slice(sql.indexOf('(') + 1));
const TODAYS = typesIn(PARTITION_SIGNATURE);
/** The function's own two, today's and the one before `since`: another list is another function. */
const OURS: ReadonlySet<string> = new Set([TODAYS, typesIn(PARTITION_FUNCTION_RETIRED_SQL)]);

const VERB = /^(create|drop)\s+(?:or\s+replace\s+)?(?:function|routine)\s+(?:if\s+exists\s+)?/i;
const NAMED = /^\s*(?:("[^"]+"|[\w$]+)\s*\.\s*)?("[^"]+"|[\w$]+)\s*(\()?/;

/** An unquoted name folds to lower case, as in Postgres, and a quoted one is kept. */
const folded = (name: string): string =>
  name.startsWith('"') ? name.slice(1, -1) : name.toLowerCase();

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
  const verb = VERB.exec(statement);
  if (verb === null) return [];
  const creates = verb[1]?.toLowerCase() === 'create';
  const rest = statement.slice(verb[0].length);
  return (creates ? [rest] : listed(rest)).flatMap((item): readonly Touch[] => {
    const [opening = '', schema = 'public', name = '', open] = NAMED.exec(item) ?? [];
    if (folded(schema) !== 'public' || folded(name) !== PARTITION_FUNCTION) return [];
    if (open === undefined) return creates ? [] : [{ creates, argTypes: null }];
    const argTypes = typesOf(item.slice(opening.length));
    return OURS.has(argTypes) ? [{ creates, argTypes }] : [];
  });
}

/** The generated block and no other `do`: one that only calls the function is somebody's own. */
const locksIt = (statement: string): boolean =>
  /^do\s+\$/i.test(statement) && statement.includes(`<<"${PARTITION_LOCKDOWN}">>`);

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
      if (held !== undefined && locksIt(statement)) {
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
