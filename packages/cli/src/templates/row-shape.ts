// The row a slice stores, as data: the columns `x g entity` / `x g resource` were asked for
// (`x g resource invoice number:text amount:money`), and whether a row can be archived. Every
// template that spells a row — the entity, the repo, the create input, the form, the table, each
// test's draft — reads it here, so a column is stated once instead of in nineteen files.

import { stripComments } from '@ultimat3/core';
import type { EntityDeclaration } from '../entity-source';
import { entitiesIn } from '../entity-source';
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

/**
 * The entity a slice is about: the one named `table` where the file declares several, else the
 * first. `table` is the slice's own (`names(feature).table`).
 */
const sliceEntityIn = (source: string, table?: string): EntityDeclaration | undefined => {
  const declared = entitiesIn(source);
  return declared.find((one) => one.table === table) ?? declared[0];
};

/** The columns every scaffolded entity declares beside the ones a caller names. */
const FIXED: Readonly<Record<string, string>> = {
  id: 'uuid',
  orgId: 'uuid',
  createdAt: 'timestamp',
};

/**
 * The shape an `entity.ts` on disk declares, or `undefined` when its columns cannot be read, one of
 * them is none this generator writes, or none names a row: then its row cannot be spelled here, and
 * no generated test stores one.
 */
export function readRowShape(entitySource: string, table?: string): RowShape | undefined {
  const declared = sliceEntityIn(entitySource, table)?.columns ?? [];
  const seen = new Map(declared.map((column) => [column.name, column.builder]));
  if (Object.entries(FIXED).some(([name, builder]) => seen.get(name) !== builder)) return undefined;
  const columns: ScaffoldColumn[] = [];
  for (const { name, builder, nullable } of declared) {
    if (Object.hasOwn(FIXED, name) || (name === 'archivedAt' && builder === 'timestamp')) continue;
    const type = COLUMN_TYPES.find((one) => one === builder);
    if (type === undefined) return undefined;
    columns.push({ name, type, nullable });
  }
  if (!columns.some((column) => column.type === 'text' && !column.nullable)) return undefined;
  return { columns, archivable: seen.has('archivedAt') };
}

/** Whether these are the columns written when none are named, in that order. */
export const isDefaultColumns = (columns: readonly ScaffoldColumn[]): boolean =>
  columns.length === DEFAULT_COLUMNS.length &&
  DEFAULT_COLUMNS.every(
    (column, index) => columns[index]?.name === column.name && columns[index]?.type === column.type,
  );

/** The columns a slice's own `repo.ts` says its list sorts by: `ListSort`, in its order. */
const listSortsOf = (repoSource: string): readonly string[] => {
  const union = /\bListSort\s*=\s*((?:\|?\s*(?:'[\w$]+'|"[\w$]+")\s*)+)/.exec(
    stripComments(repoSource),
  )?.[1];
  return [...(union ?? '').matchAll(/['"]([\w$]+)['"]/g)].map((match) => match[1] ?? '');
};

/** What a caller reads a slice's row by, or why the generator names no column for it. */
export type RowLabel =
  | { readonly column: string; readonly why?: undefined }
  | { readonly column?: undefined; readonly why: string };

/**
 * The text column that names a row of the slice on disk: the one its list sorts by, else `title`,
 * which every slice had before columns could be named, else the first required text. Columns that
 * cannot be read answer why, never `title`: a guess is a field the table does not have.
 */
export function rowLabelOf(entitySource?: string, repoSource?: string, table?: string): RowLabel {
  // No entity: this run writes the default one, or a body that reads no row.
  if (entitySource === undefined) return { column: labelOf(shapeOf({})) };
  const columns = sliceEntityIn(entitySource, table)?.columns;
  if (columns === undefined) {
    return { why: 'the columns ../entity declares could not be read when this was generated' };
  }
  const texts = columns
    .filter((column) => column.builder === 'text' && !column.nullable)
    .map((column) => column.name);
  const column =
    listSortsOf(repoSource ?? '').find((sort) => texts.includes(sort)) ??
    texts.find((text) => text === 'title') ??
    texts[0];
  return column === undefined
    ? { why: '../entity declares no required text column to name a row by' }
    : { column };
}

/**
 * The columns a read over the slice may sort by, the default first: what `repo.ts` takes, else the
 * newest-first instant and the label where the entity has them, else the key alone.
 */
export function rowSortsOf(
  entitySource?: string,
  repoSource?: string,
  table?: string,
): readonly string[] {
  const taken = listSortsOf(repoSource ?? '');
  if (taken.length > 0) return taken;
  if (entitySource === undefined) return ['createdAt', labelOf(shapeOf({}))];
  const columns = sliceEntityIn(entitySource, table)?.columns ?? [];
  const label = rowLabelOf(entitySource, undefined, table).column;
  const known = [
    ...columns.filter((column) => column.name === 'createdAt').map((column) => column.name),
    ...(label === undefined ? [] : [label]),
  ];
  return known.length > 0 ? known : ['id'];
}
