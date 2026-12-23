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
    timestamp: 'date',
    timestamptz: 'date',
    datetime: 'date',
  } as const),
);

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

/**
 * The columns, or `undefined` when none are named and the default pair is written. A name is the
 * property it becomes (`due-date` is `dueDate`); the types are `COLUMN_TYPES`, spelled exactly.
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
  const refuse = (reason: string, columns: readonly string[]): BadFlagError =>
    new BadFlagError({
      flag: 'column',
      command: `g ${kind}`,
      reason,
      fix: ['x g', kind, quoteArg(name), ...columns.map(quoteArg), ...flags].join(' '),
    });
  if (kind !== 'resource' && kind !== 'entity') {
    throw refuse(
      `"${words.join(' ')}" follows the name, and only x g resource and x g entity take columns`,
      [],
    );
  }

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
      throw refuse(
        `"${word}" is not a column: write <name>:<type>`,
        corrected(at, freeTextColumn(words)),
      );
    }
    const nullable = match[3] !== undefined;
    const mark = nullable ? ':nullable' : '';
    const type = typeOf(match[2] ?? '');
    if (type === undefined) {
      const typed = (match[2] ?? '').toLowerCase();
      const near = MEANT.get(typed) ?? nearestName(typed, COLUMN_TYPES) ?? 'text';
      throw refuse(
        `"${word}" names no column type (${COLUMN_TYPES.join(', ')})`,
        corrected(at, `${property}:${near}${mark}`),
      );
    }
    const taken = Object.hasOwn(TAKEN, property) ? TAKEN[property] : undefined;
    if (taken !== undefined) {
      throw refuse(`"${word}": ${taken}`, corrected(at, undefined));
    }
    if (columns.some((column) => column.name === property)) {
      throw refuse(`"${word}": ${property} is named twice`, corrected(at, undefined));
    }
    if (type === 'boolean' && nullable) {
      throw refuse(
        `"${word}": a checkbox answers yes or no, so the form could never send null`,
        corrected(at, `${property}:boolean`),
      );
    }
    if (match[3] === '?') {
      throw refuse(
        `"${word}": a column that may hold null is spelled ${property}:${type}:nullable`,
        corrected(at, `${property}:${type}:nullable`),
      );
    }
    columns.push({ name: property, type, nullable });
  }
  // The list sorts by it, a card prints it and every test names its rows with it.
  if (!columns.some((column) => column.type === 'text' && !column.nullable)) {
    throw refuse('no required text column: a person reads a row, and the list sorts, by one', [
      freeTextColumn(words),
      ...columns.map(spelled),
    ]);
  }
  return columns;
}
