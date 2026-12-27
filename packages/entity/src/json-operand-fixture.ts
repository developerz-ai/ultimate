// The rows and the questions of `json-operand.test.ts` and `json-operand.live.test.ts`: one table,
// asked of memory, PGlite and the production client, so all three are held to one answer.

import { type JsonValue, t } from '@ultimat3/schema';
import { text, uuid } from './columns';
import { json } from './columns-data';
import type { Database } from './database';
import { entity } from './entity';
import { entityForTable } from './registry';

const declare = () =>
  entity('json_operand_docs', {
    columns: {
      id: uuid().primaryKey(),
      label: text({ max: 20 }),
      data: json(t.json()),
      note: json(t.object({ n: t.number })).nullable(),
    },
  });

export const docs = declare();

/** A hop finds its target by name, and another file may have cleared the registry since. */
export const declareDocs = (): void => {
  if (entityForTable(docs.$table) === undefined) declare();
};

export const idOf = (index: number): string =>
  `00000000-0000-7000-8000-${String(index).padStart(12, '0')}`;

/** One row per value, named by its label. */
export const HELD: readonly (readonly [string, JsonValue])[] = [
  ['object', { a: 1 }],
  ['array', [1, 2]],
  ['text', 'draft'],
  ['number', 5],
  ['true', true],
  ['null', null],
  ['digits', '5'],
  ['deep', { b: { y: [1, { q: null, p: 0.1 }], x: 'é"\\\n' }, a: null }],
  ['big', 1e21],
  ['zero', 0],
  // The last whole number a JS number tells from its neighbours.
  ['edge', 9_007_199_254_740_992],
  ['empty', {}],
];

/** What is asked, and the labels of the rows that hold it. */
export const EQUAL: readonly (readonly [unknown, readonly string[]])[] = [
  [{ a: 1 }, ['object']],
  [[1, 2], ['array']],
  ['draft', ['text']],
  [5, ['number']],
  [true, ['true']],
  // Keys in any order at any depth, a nested `null` and an escaped text included.
  [{ a: null, b: { x: 'é"\\\n', y: [1, { p: 0.1, q: null }] } }, ['deep']],
  // What `JSON.stringify` writes as the value it wraps is that value.
  [{ a: Object(1) }, ['object']],
  // A key whose value is `undefined` is left out, as `JSON.stringify` leaves it out.
  [{ a: 1, gone: undefined }, ['object']],
  // Nothing an object overrides changes what `JSON.stringify` writes of it.
  [Object.assign([1, 2], { [Symbol.iterator]: () => [9][Symbol.iterator]() }), ['array']],
  [Object.assign(new Boolean(true), { valueOf: () => false }), ['true']],
  // One number, however it is written: `1e21` is stored as its digits, and there is one zero.
  [1_000_000_000_000_000_000_000, ['big']],
  [-0, ['zero']],
  [{}, ['empty']],
];

/**
 * JSON text handed as a string, and the labels of the rows holding the value it spells: what
 * Postgres answered while text was the only operand it took. A row holding that very STRING is not
 * among them, or a filtered delete written then would reach rows it never did.
 */
export const JSON_TEXT: readonly (readonly [string, readonly string[]])[] = [
  [JSON.stringify({ a: 1 }), ['object']],
  ['"draft"', ['text']],
  ['true', ['true']],
  ['[1, 2]', ['array']],
  // The one way to ask for the JSON `null` of a NOT NULL column.
  ['null', ['null']],
  ['5', ['number']],
  ['0.50e1', ['number']],
  ['"5"', ['digits']],
  ['1E21', ['big']],
  // Its digits, as `numeric` keeps them: a JS number would round the second onto the first.
  ['9007199254740992', ['edge']],
  ['9007199254740993', []],
  ['1e400', []],
  // The last a `numeric` holds on either side of its point, and a zero, which is one zero.
  ['1e131071', []],
  ['1e-16383', []],
  ['0e999999', ['zero']],
  ['{"a": 1.0}', ['object']],
];

/** The near misses: another order of an array, a missing or extra key, another type. */
export const NOT_EQUAL: readonly (readonly [unknown])[] = [
  [[2, 1]],
  [[1]],
  [{ a: 1, b: null }],
  [{ a: '1' }],
  [{ A: 1 }],
  [[]],
  [false],
  ['Draft'],
  [0.1],
];

/** `note` is set on the first row alone: every other one holds SQL NULL. */
export const seedDocs = async (db: Database<{ docs: typeof docs }>): Promise<void> => {
  await db.docs.insertAll(
    HELD.map(([label, data], index) => ({
      id: idOf(index),
      label,
      data,
      note: index === 0 ? { n: 1 } : null,
    })),
  );
};
