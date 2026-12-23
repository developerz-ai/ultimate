// The row a slice stores, as data: the columns `x g entity` / `x g resource` were asked for
// (`x g resource invoice number:text amount:money`), and whether a row can be archived. Every
// template that spells a row — the entity, the repo, the create input, the form, the table, each
// test's draft — reads it here, so a column is stated once instead of in nineteen files.

import { stripComments } from '@ultimat3/core';
import type { NameSet } from './naming';

/**
 * The column types a generator writes end to end: a builder, a create input, a form control, a
 * table cell and a test value. `timestamp` is not one: a browser's `datetime-local` has no zone, and
 * a form that guessed one is the ambient default the framework refuses. Declare it by hand.
 */
export const COLUMN_TYPES = ['text', 'integer', 'boolean', 'money', 'date', 'uuid'] as const;

export type ColumnType = (typeof COLUMN_TYPES)[number];

export interface ScaffoldColumn {
  readonly name: string;
  readonly type: ColumnType;
  /** `due:date:nullable` — the column may hold null, and a caller may leave it out. */
  readonly nullable: boolean;
}

/** What a generator writes when nobody names a column. */
export const DEFAULT_COLUMNS: readonly ScaffoldColumn[] = [
  { name: 'title', type: 'text', nullable: false },
  { name: 'price', type: 'money', nullable: false },
];

export interface RowShape {
  readonly columns: readonly ScaffoldColumn[];
  /** The row carries `archivedAt`, and the list reads the rows where it is null. */
  readonly archivable: boolean;
}

/** What a target asked for: absent is the default columns, and a row nothing archives. */
export const shapeOf = (asked: Partial<RowShape>): RowShape => ({
  columns: asked.columns ?? DEFAULT_COLUMNS,
  archivable: asked.archivable === true,
});

/**
 * The column a person reads a row by: the first required text. The list sorts by it, the card
 * prints it and each test names its rows with it, so a slice with none is refused before a file is
 * planned (`generate-columns.ts`) rather than written around an id.
 */
export const labelOf = (shape: RowShape): string =>
  shape.columns.find((column) => column.type === 'text' && !column.nullable)?.name ?? 'title';

/** The columns that leave the server, quoted. One list, read by the declaration and by its test. */
export const viewKeys = (shape: RowShape): readonly string[] =>
  ['id', ...shape.columns.map((column) => column.name), 'createdAt']
    .concat(shape.archivable ? ['archivedAt'] : [])
    .map((key) => `'${key}'`);

export const hasType = (shape: RowShape, type: ColumnType): boolean =>
  shape.columns.some((column) => column.type === type);

/** One value of each type, as source: legal under every rule `x g entity` writes. */
const sampleOf = (type: ColumnType): string => {
  switch (type) {
    case 'text':
      return "'some text'";
    case 'integer':
      return '3';
    case 'boolean':
      return 'true';
    case 'money':
      return "{ minor: 1200, currency: 'USD' }";
    case 'date':
      return "'2026-01-31'";
    case 'uuid':
      return "'00000000-0000-4000-8000-00000000000a'";
  }
};

/** `title` when `value` is the shorthand, else `title: 'kept'`. */
const property = (name: string, value: string): string =>
  name === value ? name : `${name}: ${value}`;

/**
 * One column's property in a test's row: the label column holds `label` (a variable's name or a
 * literal), a nullable one null. A `date()` row value is branded, so its literal is cast to
 * `<Feature>['<column>']` (`rowTypeImport`).
 */
const propertyOf = (
  shape: RowShape,
  feature: NameSet,
  column: ScaffoldColumn,
  label: string,
  money: string,
): string => {
  if (column.nullable) return property(column.name, 'null');
  if (column.name === labelOf(shape)) return property(column.name, label);
  if (column.type === 'money') return property(column.name, money);
  if (column.type !== 'date') return property(column.name, sampleOf(column.type));
  return property(column.name, `${sampleOf('date')} as ${feature.pascal}['${column.name}']`);
};

/** What a caller supplies. A nullable column is left out, which is what makes it one. */
export const draftProperties = (
  shape: RowShape,
  feature: NameSet,
  label: string,
  money = sampleOf('money'),
): readonly string[] =>
  shape.columns
    .filter((column) => !column.nullable)
    .map((column) => propertyOf(shape, feature, column, label, money));

/** The columns of a whole row, in the entity's order, after its `id` and `orgId`. */
export const rowProperties = (
  shape: RowShape,
  feature: NameSet,
  label: string,
  money = sampleOf('money'),
): readonly string[] => [
  ...shape.columns.map((column) => propertyOf(shape, feature, column, label, money)),
  'createdAt: new Date(0)',
  ...(shape.archivable ? ['archivedAt: null'] : []),
];

/** The insert a test makes: `{ orgId, title, price: { … } }`, the label a local named like it. */
export const draftOf = (
  shape: RowShape,
  feature: NameSet,
  org: string,
  label: string,
  money?: string,
): string =>
  `{ ${[property('orgId', org), ...draftProperties(shape, feature, label, money)].join(', ')} }`;

/** The row type a draft's `date` cast names, for a test that has no other use for it. */
export const rowTypeImport = (shape: RowShape, feature: NameSet, from: string): string =>
  shape.columns.some((column) => column.type === 'date' && !column.nullable)
    ? `\nimport type { ${feature.pascal} } from '${from}';`
    : '';

/** `    title: text({ max: 200 }),` — one column of an `entity.ts`, as this generator prints it. */
const COLUMN_LINE = /^ {4}([A-Za-z_$][\w$]*): ([A-Za-z_$][\w$]*)\((.*)$/gm;

/** The columns every scaffolded entity declares beside the ones a caller names. */
const FIXED: Readonly<Record<string, string>> = {
  id: 'uuid',
  orgId: 'uuid',
  createdAt: 'timestamp',
};

/**
 * The shape an `entity.ts` on disk declares, or `undefined` when a column in it is none this
 * generator writes: then its row cannot be spelled here, and no generated test stores one.
 */
export function readRowShape(entitySource: string): RowShape | undefined {
  const lines = [...stripComments(entitySource).matchAll(COLUMN_LINE)];
  const seen = new Map(lines.map((line) => [line[1] ?? '', line[2] ?? '']));
  if (Object.entries(FIXED).some(([name, builder]) => seen.get(name) !== builder)) return undefined;
  const columns: ScaffoldColumn[] = [];
  for (const line of lines) {
    const [name = '', builder = '', rest = ''] = line.slice(1);
    if (Object.hasOwn(FIXED, name) || (name === 'archivedAt' && builder === 'timestamp')) continue;
    const type = COLUMN_TYPES.find((one) => one === builder);
    if (type === undefined) return undefined;
    columns.push({ name, type, nullable: rest.includes('.nullable()') });
  }
  return { columns, archivable: seen.has('archivedAt') };
}

/** Whether these are the columns written when none are named, in that order. */
export const isDefaultColumns = (columns: readonly ScaffoldColumn[]): boolean =>
  columns.length === DEFAULT_COLUMNS.length &&
  DEFAULT_COLUMNS.every(
    (column, index) => columns[index]?.name === column.name && columns[index]?.type === column.type,
  );

/**
 * The text column a slice on disk sorts its list by. Its own `repo.ts` says so (`ListSort`); a repo
 * that does not is answered from the entity: `title`, which every slice had before columns could be
 * named, else the first required text.
 */
export function labelColumnOf(entitySource?: string, repoSource?: string): string {
  const listed = /\bListSort\s*=\s*'createdAt'\s*\|\s*'([A-Za-z_$][\w$]*)'/.exec(
    repoSource ?? '',
  )?.[1];
  if (listed !== undefined) return listed;
  const texts = [...stripComments(entitySource ?? '').matchAll(COLUMN_LINE)]
    .filter((line) => line[2] === 'text' && !(line[3] ?? '').includes('.nullable()'))
    .map((line) => line[1] ?? '');
  return texts.includes('title') ? 'title' : (texts[0] ?? 'title');
}
