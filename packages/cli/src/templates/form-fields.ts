// The form's half of a row's columns: which control each type gets, what it sends, and what the
// generated island test types into it. One entry per column type, read by the form's source, its
// states and its test (`resource-form-island.ts`).

import { columnLabel } from './admin-catalog';
import { names } from './naming';
import type { RowShape, ScaffoldColumn } from './row-shape';
import { hasType, labelOf } from './row-shape';

const indented = (lines: readonly string[], indent: string): string =>
  lines.map((line) => `${indent}${line}`).join('\n');

/** `<Input>`'s own type or keypad, where a column wants one. Never `type="number"` (`Input.tsx`). */
const CONTROL: ReadonlyMap<ScaffoldColumn['type'], string> = new Map([
  ['money', 'inputmode="decimal"'],
  ['integer', 'inputmode="numeric"'],
  ['date', 'type="date"'],
]);

/** `typedTitle`: prefixed, so a column named `state` or `props` never meets one of the form's own. */
const signal = (column: string): string => `Typed${names(column).pascal}`;
const reads = (column: string): string => `typed${names(column).pascal}()`;

const field = ({ name, type }: ScaffoldColumn): readonly string[] => {
  const control = CONTROL.get(type);
  return type === 'boolean'
    ? [
        '<Checkbox',
        `  label={props.labels.${name}}`,
        `  checked={${reads(name)}}`,
        `  onChange={(event) => set${signal(name)}(event.currentTarget.checked)}`,
        '/>',
      ]
    : [
        `<Field label={props.labels.${name}}>`,
        '  {(control) => (',
        '    <Input',
        '      {...control}',
        ...(control === undefined ? [] : [`      ${control}`]),
        `      value={${reads(name)}}`,
        `      onInput={(event) => set${signal(name)}(event.currentTarget.value)}`,
        '    />',
        '  )}',
        '</Field>',
      ];
};

/**
 * What a generated island test finds a control by: the words a reader sees beside it. The label
 * names its field through `for`, so a label nobody can see, or one tied to nothing, is red.
 */
export const LABELLED = `/** The control a visible label names: the label's words, its \`for\`, the field with that id. */
const labelled = (mounted: MountedIsland, words: string): FakeElement | null => {
  const id = mounted
    .all('label')
    .find((label) => label.textContent === words)
    ?.getAttribute('for');
  return typeof id === 'string' ? mounted.find(\`#\${id}\`) : null;
};
`;

/** The controls, one per column, in the entity's order. */
export const formFields = (shape: RowShape): string =>
  shape.columns.map((column) => indented(field(column), '      ')).join('\n');

/** One signal per control: a write to one never re-sets another, which would undo an autofill. */
export const formSignals = (shape: RowShape): string =>
  shape.columns
    .map(({ name, type }) => {
      const blank = type === 'boolean' ? 'false' : "''";
      return `  const [typed${names(name).pascal}, set${signal(name)}] = createSignal(${blank});`;
    })
    .join('\n');

/** What one column sends: text as typed, a number as a number, money as minor units. */
const sent = ({ name, type, nullable }: ScaffoldColumn): string => {
  const typed = reads(name);
  if (type === 'boolean') return typed;
  if (type === 'integer') return `integerOf(${typed})`;
  const value = type === 'money' ? `fromDecimal(${typed}, props.currency)` : typed;
  return nullable ? `${typed} === '' ? null : ${value}` : value;
};

/** The create action's input, built from what was typed. */
export const formBody = (shape: RowShape): string =>
  indented(
    shape.columns.map((column) => `${column.name}: ${sent(column)},`),
    '        ',
  );

/** The one converter a form needs of its own, and only when a column is an integer. */
export const integerHelper = (shape: RowShape): string =>
  hasType(shape, 'integer')
    ? `/**
 * What a number field sends. Blank is null, never 0; anything that is not a whole number goes as it
 * was typed, so the server refuses it by name instead of the form guessing what was meant.
 */
const integerOf = (typed: string): number | string | null => {
  if (typed.trim() === '') return null;
  const value = Number(typed);
  return Number.isInteger(value) ? value : typed;
};

`
    : '';

/** What the island's test types into one control, and what the form must then post for it. */
const typedAs = (type: ScaffoldColumn['type']): readonly [typed: string, sent: string] => {
  switch (type) {
    case 'text':
      return ['some text', "'some text'"];
    case 'integer':
      return ['3', '3'];
    case 'boolean':
      return ['', 'false'];
    case 'money':
      return ['12.50', "{ minor: 1250, currency: 'USD' }"];
    case 'date':
      return ['2026-01-31', "'2026-01-31'"];
    case 'uuid':
      return ['00000000-0000-4000-8000-00000000000a', "'00000000-0000-4000-8000-00000000000a'"];
  }
};

/** `Title: 'First invoice'` per required control: what the island test types, by its label. */
export const typedFields = (shape: RowShape, label: string): string =>
  indented(
    shape.columns
      .filter((column) => !column.nullable && column.type !== 'boolean')
      .map((column) => {
        const key = columnLabel(column.name);
        const value = column.name === labelOf(shape) ? label : typedAs(column.type)[0];
        return `${/^[A-Za-z]+$/.test(key) ? key : `'${key}'`}: '${value}',`;
      }),
    '      ',
  );

/** The body that form must then post: a nullable column nobody filled is null. */
export const postedBody = (shape: RowShape, label: string): string =>
  indented(
    shape.columns.map((column) => {
      const value = column.name === labelOf(shape) ? `'${label}'` : typedAs(column.type)[1];
      return `${column.name}: ${column.nullable ? 'null' : value},`;
    }),
    '      ',
  );

/** The German a photographed state uses to ask whether long words still fit. */
const LONG: ReadonlyMap<string, string> = new Map([
  ['title', 'Bezeichnung des Beitrags'],
  ['price', 'Preis'],
]);

const longLabel = (name: string): string =>
  LONG.get(name) ?? `${columnLabel(name)} (ausführliche Bezeichnung)`;

/** `title: 'Title',` per column, as the server would have translated it. */
export const labelLines = (shape: RowShape, indent: string, long = false): string =>
  indented(
    shape.columns.map(({ name }) => `${name}: '${long ? longLabel(name) : columnLabel(name)}',`),
    indent,
  );

export const longLabelOf = (shape: RowShape): string => longLabel(labelOf(shape));
