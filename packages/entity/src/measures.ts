// Single responsibility: what a multi-measure aggregate MEANS — the measure shape, which ones a call
// may ask for, and how each is judged before either driver builds anything. Both drivers plan from
// here, so `aggregate({ … })` is the same refusal and the same answer against memory and Postgres.

import { renderFixShellArg } from '@ultimat3/core';
import { type AggregateFn, aggregateColumnOf } from './aggregate';
import { columnFor } from './column';
import { GROUPABLE_KINDS } from './count-by';
import type { EntityCore } from './entity';
import { EntityError } from './errors';
import { screenPredicates, settledWhere } from './predicate-screen';
import type { FindManyArgs } from './repo';
import type { Predicate } from './tenancy';
import type { AnyColumn } from './types';

/** `count`, then the four `aggregate.ts` already defines. A sixth is a member there first. */
export type MeasureFn = 'count' | AggregateFn;

/**
 * One output of `aggregate({ name: measure })`. `count` without a column is `count(*)`; with one it
 * counts that column's non-null values. `where` narrows THIS measure only — `count(*) filter (where
 * …)` — inside the rows the chain already matched, so tenancy and soft delete still bound it.
 */
export interface Measure {
  readonly fn: MeasureFn;
  readonly column?: string;
  readonly where?: readonly Predicate[];
}

export type MeasureMap = Readonly<Record<string, Measure>>;

/**
 * Every function a chain may ask for. `MeasureFn` is what a repository was written for, an exhaustive
 * `Record` over it included, so a function that came later stands beside it and never in it: such a
 * repository is not handed one (`read-aggregates.ts`). A distinct count is a function and no flag on
 * `count`, which one that does not know it would answer as the plain count.
 */
export type AskedFn = MeasureFn | 'countDistinct';

export type AskedMeasures = Readonly<
  Record<string, Omit<Measure, 'fn'> & { readonly fn: AskedFn }>
>;

/** `countBy(column, args, { where })`: each group's count of the rows that satisfy `where`. */
export interface CountByOptions {
  readonly where?: readonly Predicate[];
}

/** The repository member both drivers add — optional on `Repo`, so a hand-written driver compiles. */
export interface MeasureReads {
  aggregates(measures: MeasureMap, args?: FindManyArgs): Promise<Readonly<Record<string, unknown>>>;
}

/**
 * How many measures one statement carries. A dashboard tile asks for a handful; past this it is a
 * report, and the select list of one statement is not where a report is built.
 */
export const MAX_MEASURES = 32;

const FNS: ReadonlySet<unknown> = new Set<AskedFn>([
  'count',
  'countDistinct',
  'sum',
  'avg',
  'min',
  'max',
]);

/** A measure judged: its name, its function, the column it reads (absent for `count(*)`). */
export interface PlannedMeasure {
  readonly name: string;
  readonly fn: AskedFn;
  readonly property: string | undefined;
  readonly column: AnyColumn | undefined;
  readonly where: readonly Predicate[];
}

/** Whether a function answers how many: a number, `0` over no rows, never `null` and never a unit. */
export const isCount = (fn: AskedFn): fn is 'count' | 'countDistinct' =>
  fn === 'count' || fn === 'countDistinct';

/** The two calls that take measures, judged alike; a refusal names the one that was written. */
export type MeasureCall = 'aggregate' | 'aggregateBy';

const EXAMPLE = "{ total: { fn: 'count' }, paid: { fn: 'sum', column: '<column>' } }";

/** `call` as an author writes it, around the measures given. */
const written = (call: MeasureCall, measures: string): string =>
  call === 'aggregate' ? `aggregate(${measures})` : `aggregateBy([…], ${measures})`;

const refused = (
  entity: { readonly $name: string },
  call: MeasureCall,
  cause: string,
  fix?: string,
): EntityError =>
  new EntityError({
    code: 'X_AGGREGATE_UNSUPPORTED',
    cause: `${entity.$name}.${call}(…): ${cause}`,
    fix: fix ?? `${entity.$name}.${written(call, EXAMPLE)}`,
  });

/** A value from an app, rendered so building the message cannot throw instead of refusing. */
const shown = (value: unknown): string =>
  typeof value === 'string' ? `'${value}'` : value === null ? 'null' : `a ${typeof value}`;

const FILTERED = "{ paid: { fn: 'count', where: [['<column>', 'eq', '<value>']] } }";

/**
 * A measure's filter as a list of what `isOne` reads: a chain's tuples, a repository's predicates. Every
 * slot is asked, a hole in the list as well, which `map` steps over and a driver does not.
 */
export const filterSlots = <T>(
  entity: { readonly $name: string },
  call: MeasureCall,
  where: unknown,
  isOne: (slot: unknown) => slot is T,
): readonly T[] => {
  const fix = `${entity.$name}.${written(call, FILTERED)}`;
  if (!Array.isArray(where)) {
    const cause = `a measure's where is ${shown(where)}, not a list of predicates`;
    throw refused(entity, call, cause, fix);
  }
  return Array.from(where as readonly unknown[], (slot, at) => {
    if (isOne(slot)) return slot;
    const cause = `a measure's where holds ${shown(slot)} at ${at}, not a predicate`;
    throw refused(entity, call, cause, fix);
  });
};

const isPredicate = (slot: unknown): slot is Predicate =>
  typeof (slot as Partial<Predicate> | null | undefined)?.column === 'string';

/**
 * Filters judged as the chain's own are: an operator outside the vocabulary, a whole money value.
 * A column the entity never declared is refused too — `physicalName` would refuse it in Postgres
 * and memory would read `undefined` as NULL and answer zero.
 */
export const screenMeasureFilter = <Row>(
  entity: EntityCore<Row>,
  where: readonly Predicate[],
  call: MeasureCall = 'aggregate',
): readonly Predicate[] => {
  const slots = filterSlots(entity, call, where, isPredicate);
  // The measure's own refusal first: `screenPredicates` refuses an undeclared column too, under the
  // read path's code, and a measure's caller is owed the aggregate's.
  for (const predicate of slots) {
    const [property = predicate.column] = predicate.column.split('.');
    if (predicate.op !== 'matches' && columnFor(entity.$columns, property) === undefined) {
      throw refused(
        entity,
        call,
        `a measure filters on "${predicate.column}", which ${entity.$name} does not declare`,
        `x entities show ${renderFixShellArg(entity.$name, '<entity>')} --json   # the columns a filter can name`,
      );
    }
  }
  screenPredicates(entity, slots);
  return settledWhere(entity as EntityCore, slots);
};

/**
 * `countBy`'s filter, judged as a measure's is. No filter is an absent one and nothing else: a `null`
 * from untyped code counted every row, which is an answer to a question nobody asked.
 */
export const countByFilter = <Row>(
  entity: EntityCore<Row>,
  options: CountByOptions | undefined,
): readonly Predicate[] =>
  options?.where === undefined ? [] : screenMeasureFilter(entity, options.where);

/**
 * The kinds a distinct count takes: `countBy`'s, whose `=` is one answer in both drivers. A `jsonb`
 * or an amount has no such equality here, and an instant's is the microsecond a `Date` cannot hold.
 */
const distinctColumnOf = <Row>(
  entity: EntityCore<Row>,
  name: string,
  property: string,
  call: MeasureCall,
): AnyColumn => {
  const column = columnFor(entity.$columns, property);
  if (column !== undefined && GROUPABLE_KINDS.has(column.$meta.kind)) return column;
  const candidates = Object.entries(entity.$columns)
    .filter(([, each]) => GROUPABLE_KINDS.has(each.$meta.kind))
    .map(([candidate]) => candidate);
  throw refused(
    entity,
    call,
    column === undefined
      ? `measure '${name}' counts "${property}", which ${entity.$name} does not declare`
      : `measure '${name}' counts the different values of "${property}", and a ${column.$meta.kind} column's have no equality both drivers answer the same way`,
    candidates.length === 0
      ? undefined
      : `${entity.$name}.${written(call, `{ ${name}: { fn: 'countDistinct', column: '${candidates[0]}' } }`)}   # countDistinct takes one of: ${candidates.join(', ')}`,
  );
};

const planOne = <Row>(
  entity: EntityCore<Row>,
  name: string,
  measure: unknown,
  call: MeasureCall,
): PlannedMeasure => {
  if (typeof measure !== 'object' || measure === null) {
    throw refused(
      entity,
      call,
      `measure '${name}' is ${shown(measure)}, not { fn, column?, where? }`,
    );
  }
  const { fn, column, where = [] } = measure as Partial<AskedMeasures[string]>;
  if (!FNS.has(fn)) {
    throw refused(
      entity,
      call,
      `measure '${name}' names fn ${shown(fn)} — one of: ${[...FNS].join(', ')}`,
    );
  }
  const filter = screenMeasureFilter(entity, where, call);
  if (fn === 'count') {
    if (column === undefined)
      return { name, fn, property: undefined, column: undefined, where: filter };
    const declared = columnFor(entity.$columns, column);
    if (declared === undefined) {
      throw refused(
        entity,
        call,
        `measure '${name}' counts "${column}", which ${entity.$name} does not declare`,
      );
    }
    return { name, fn, property: column, column: declared, where: filter };
  }
  if (typeof column !== 'string') {
    throw refused(entity, call, `measure '${name}' is ${String(fn)} with no column`);
  }
  if (fn === 'countDistinct') {
    const declared = distinctColumnOf(entity, name, column, call);
    return { name, fn, property: column, column: declared, where: filter };
  }
  // The same judgement `sum('title')` gets, so a kind with no aggregate is one refusal everywhere.
  const declared = aggregateColumnOf(entity, fn as AggregateFn, column);
  return { name, fn: fn as AggregateFn, property: column, column: declared, where: filter };
};

/** The ceiling, over every measure of a CALL: one that is answered in several parts asks it whole. */
export const assertMeasureCount = (
  entity: { readonly $name: string },
  count: number,
  call: MeasureCall = 'aggregate',
): void => {
  if (count <= MAX_MEASURES) return;
  throw refused(
    entity,
    call,
    `${count} measures in one statement, past ${MAX_MEASURES}`,
    `${entity.$name}.${written(call, '{ … }')}   # split into calls of at most ${MAX_MEASURES} measures`,
  );
};

/** Every measure judged, in the order the caller wrote them — refused before any row is read. */
export const planMeasures = <Row>(
  entity: EntityCore<Row>,
  measures: AskedMeasures,
  call: MeasureCall = 'aggregate',
): readonly PlannedMeasure[] => {
  if (typeof measures !== 'object' || measures === null || Array.isArray(measures)) {
    throw refused(entity, call, `the measures are ${shown(measures)}, not { name: measure }`);
  }
  const names = Object.keys(measures);
  if (names.length === 0) throw refused(entity, call, 'no measures — there is nothing to compute');
  assertMeasureCount(entity, names.length, call);
  return names.map((name) => planOne(entity, name, measures[name], call));
};

/**
 * A repository with no `aggregates` — a hand-written driver, which the contract lets omit it. The
 * fix is the equivalent the contract does guarantee: one aggregate per call.
 */
export const measuresUnsupported = (entityName: string): EntityError =>
  new EntityError({
    code: 'X_AGGREGATE_UNSUPPORTED',
    cause: `${entityName}.aggregate({ … }) reached a repository that does not implement aggregates(measures, args): a hand-written driver, which the contract lets omit it`,
    fix: `db.${entityName}.count() / .sum('<column>')   # one aggregate per call; or a driver that implements aggregates (postgresDriver(), memoryDriver())`,
  });
