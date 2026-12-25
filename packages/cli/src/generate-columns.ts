// The columns named after `x g resource <name>` / `x g entity <name>`: `number:text due:date:nullable`.
// Read and refused before a file is planned, each refusal carrying the whole corrected command.

import { nearestName } from '@ultimat3/core';
import { BadFlagError } from './errors';
import type { Generator } from './generate-kinds';
import { quoteArg } from './shell-quote';
import { camel } from './templates/naming';
import type { ColumnType, ScaffoldColumn } from './templates/row-shape';
import { COLUMN_TYPES } from './templates/row-shape';

/**
 * `name:type`, `:nullable` for a column that may hold null. A word and not a `?`: zsh reads an
 * unquoted `due:date?` as a file pattern and refuses to run the command at all.
 */
const COLUMN = /^([A-Za-z][A-Za-z0-9_-]*)(?::([A-Za-z]*)(:nullable|\?)?)?$/;

/** What the generator declares itself, and the words its form's labels already use. */
const TAKEN: Readonly<Record<string, string>> = {
  id: 'the generator declares it: the primary key',
  orgId: 'the generator declares it: the tenant',
  createdAt: 'the generator declares it: when the row was written',
  archivedAt: 'the generator declares it: when the row was archived',
  submit: "the form's own label uses the name",
  saved: "the form's own label uses the name",
  retry: "the form's own label uses the name",
};

/** Other tools' spellings of the six types, for the corrected command only: none is accepted. */
const MEANT: ReadonlyMap<string, ColumnType> = new Map(
  Object.entries({
    string: 'text',
    varchar: 'text',
    number: 'integer',
    int: 'integer',
    bigint: 'integer',
    bool: 'boolean',
    decimal: 'money',
    float: 'money',
  } as const),
);

/**
 * An instant, which no generator writes: a browser's `datetime-local` has no zone (`row-shape.ts`).
 * Left out of the corrected command and named after it. Answered as `date`, it was a column that
 * compiled and had lost the time of day.
 */
const INSTANTS: ReadonlySet<string> = new Set(['timestamp', 'timestamptz', 'datetime', 'instant']);

const typeOf = (word: string): ColumnType | undefined => COLUMN_TYPES.find((type) => type === word);

const spelled = (column: ScaffoldColumn): string =>
  `${column.name}:${column.type}${column.nullable ? ':nullable' : ''}`;

/** A required text column none of `words` names yet: the one a correction may add. */
const freeTextColumn = (words: readonly string[]): string => {
  const named = new Set(words.map((word) => camel(COLUMN.exec(word)?.[1] ?? '')));
  // One more candidate than there are words, so one is always free.
  const candidates = ['title', 'name', ...words.map((_, index) => `title${index + 2}`)];
  return `${candidates.find((candidate) => !named.has(candidate)) ?? 'title'}:text`;
};

/** One reading: the columns, or the first thing wrong and the words with that corrected. */
type Reading =
  | { readonly columns: readonly ScaffoldColumn[] }
  | { readonly reason: string; readonly words: readonly string[]; readonly instant?: string };

/**
 * The columns, or `undefined` when none are named and the default pair is written. A name is the
 * property it becomes (`due-date` is `dueDate`); the types are `COLUMN_TYPES`, spelled exactly.
 * A refusal names EVERY word that is wrong, and its command is one this reader accepts.
 * `flags` are the run's own, ready to paste (`reproducedFlags`): a corrected command without its
 * `--feature` writes into another slice.
 */
export function readColumns(
  words: readonly string[],
  kind: Generator,
  name: string,
  flags: readonly string[] = [],
): readonly ScaffoldColumn[] | undefined {
  if (words.length === 0) return undefined;
  const refuse = (reason: string, columns: readonly string[], note = ''): BadFlagError =>
    new BadFlagError({
      flag: 'column',
      command: `g ${kind}`,
      reason,
      fix: `${['x g', kind, quoteArg(name), ...columns.map(quoteArg), ...flags].join(' ')}${note}`,
    });
  if (kind !== 'resource' && kind !== 'entity') {
    throw refuse(
      `"${words.join(' ')}" follows the name, and only x g resource and x g entity take columns`,
      [],
    );
  }
  const reasons: string[] = [];
  const instants: string[] = [];
  let left = words;
  for (;;) {
    const reading = readOnce(left);
    if ('columns' in reading) {
      if (reasons.length === 0) return reading.columns;
      const byHand = instants.map((property) => `${property}: timestamp()`).join(', ');
      throw refuse(
        reasons.join('; '),
        left,
        instants.length === 0 ? '' : `   # then add ${byHand} to the slice's entity.ts by hand`,
      );
    }
    reasons.push(reading.reason);
    if (reading.instant !== undefined) instants.push(reading.instant);
    left = reading.words;
  }
}

/** Every correction removes a word, or gives it a form that is not corrected again: it ends. */
function readOnce(words: readonly string[]): Reading {
  const columns: ScaffoldColumn[] = [];
  const corrected = (at: number, word: string | undefined): readonly string[] => [
    ...columns.map(spelled),
    ...(word === undefined ? [] : [word]),
    ...words.slice(at + 1),
  ];
  for (const [at, word] of words.entries()) {
    const match = COLUMN.exec(word);
    const property = camel(match?.[1] ?? '');
    if (match === null || property === '') {
      return {
        reason: `"${word}" is not a column: write <name>:<type>`,
        words: corrected(at, freeTextColumn(words)),
      };
    }
    const nullable = match[3] !== undefined;
    const mark = nullable ? ':nullable' : '';
    const type = typeOf(match[2] ?? '');
    if (type === undefined) {
      const typed = (match[2] ?? '').toLowerCase();
      if (INSTANTS.has(typed)) {
        return {
          reason: `"${word}" is an instant, and a form has no time zone to read one in`,
          words: corrected(at, undefined),
          instant: property,
        };
      }
      const near = MEANT.get(typed) ?? nearestName(typed, COLUMN_TYPES) ?? 'text';
      return {
        reason: `"${word}" names no column type (${COLUMN_TYPES.join(', ')})`,
        words: corrected(at, `${property}:${near}${mark}`),
      };
    }
    const taken = Object.hasOwn(TAKEN, property) ? TAKEN[property] : undefined;
    if (taken !== undefined) {
      return { reason: `"${word}": ${taken}`, words: corrected(at, undefined) };
    }
    if (columns.some((column) => column.name === property)) {
      return {
        reason: `"${word}": ${property} is named twice`,
        words: corrected(at, undefined),
      };
    }
    if (type === 'boolean' && nullable) {
      return {
        reason: `"${word}": a checkbox answers yes or no, so the form could never send null`,
        words: corrected(at, `${property}:boolean`),
      };
    }
    if (match[3] === '?') {
      return {
        reason: `"${word}": a column that may hold null is spelled ${property}:${type}:nullable`,
        words: corrected(at, `${property}:${type}:nullable`),
      };
    }
    columns.push({ name: property, type, nullable });
  }
  // The list sorts by it, a card prints it and every test names its rows with it.
  if (!columns.some((column) => column.type === 'text' && !column.nullable)) {
    return {
      reason: 'no required text column: a person reads a row, and the list sorts, by one',
      words: [freeTextColumn(words), ...columns.map(spelled)],
    };
  }
  return { columns };
}
