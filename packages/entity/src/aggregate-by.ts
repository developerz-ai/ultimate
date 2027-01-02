// Single responsibility: what a GROUPED aggregate means — which columns rows may be grouped by, the
// optional time bucket beside them, the ceiling on groups and the order they come back in. Both
// drivers plan and finish from here, so `aggregateBy([…], { … })` is one answer and one refusal.

import { columnFor } from './column';
import { byGroupValue, GROUPABLE_KINDS, groupValue, MAX_GROUPS } from './count-by';
import { kindOf } from './cursor';
import type { EntityCore } from './entity';
import { EntityError } from './errors';
import { type AskedMeasures, type PlannedMeasure, planMeasures } from './measures';
import type { FindManyArgs } from './repo';
import { type SeriesPlan, type SeriesUnit, seriesPlanOf } from './time-bucket';
import type { AnyColumn, ColumnKind } from './types';

/** The output a time bucket is answered under. No measure and no group column may take it. */
export const BUCKET = 'bucket';

/** A bucket of time to group by: `series`' own, judged and truncated by the same rules. */
export interface AggregateBucket<On extends string = string> {
  readonly on: On;
  readonly unit: SeriesUnit;
  /** IANA, required: a bucket in the session's zone is a bucket in nobody's. */
  readonly timeZone: string;
}

/** `aggregateBy`'s request, row-agnostic: the repository half of `ReadBuilder.aggregateBy`. */
export interface AggregateBySpec {
  readonly by: readonly string[];
  readonly measures: AskedMeasures;
  readonly bucket?: AggregateBucket | undefined;
}

/** The repository member both drivers add — optional on `Repo`, so a hand-written driver compiles. */
export interface GroupedReads {
  aggregateBy(
    spec: AggregateBySpec,
    args?: FindManyArgs,
  ): Promise<readonly Readonly<Record<string, unknown>>[]>;
}

/** One column to group by. `path` is the property, or a money column's `<property>.currency`. */
export interface GroupKey {
  readonly path: string;
  readonly kind: ColumnKind;
  /** Undefined for a currency, which is no column of its own: its text is the value. */
  readonly column: AnyColumn | undefined;
}

export interface AggregateByPlan {
  readonly keys: readonly GroupKey[];
  readonly measures: readonly PlannedMeasure[];
  readonly bucket: SeriesPlan | null;
}

/**
 * `countBy`'s kinds and `date()`: a group here is a property of a row and not the key of a `Map`, so
 * the test is equality alone, and a calendar date's is its text's.
 */
const GROUP_KINDS: ReadonlySet<ColumnKind> = new Set<ColumnKind>([...GROUPABLE_KINDS, 'date']);

const groupPaths = <Row>(entity: EntityCore<Row>): readonly string[] =>
  Object.entries(entity.$columns).flatMap(([property, column]) =>
    column.$meta.kind === 'money'
      ? [`${property}.currency`]
      : GROUP_KINDS.has(column.$meta.kind)
        ? [property]
        : [],
  );

const refused = <Row>(entity: EntityCore<Row>, cause: string, fix?: string): EntityError => {
  const [first = '<column>'] = groupPaths(entity);
  return new EntityError({
    code: 'X_AGGREGATE_UNSUPPORTED',
    cause: `${entity.$name}.aggregateBy(…): ${cause}`,
    fix:
      fix ??
      `db.${entity.$name}.aggregateBy(['${first}'], { total: { fn: 'count' } })   # group by any of: ${groupPaths(entity).join(', ')}`,
  });
};

const keyOf = <Row>(entity: EntityCore<Row>, path: unknown): GroupKey => {
  if (typeof path !== 'string') throw refused(entity, `a column to group by is a ${typeof path}`);
  const kind = kindOf(entity, path);
  // `minor` alone is a number in no currency: grouping by it would file 5 EUR under 5 USD.
  if (kind === 'char' && path.endsWith('.currency') && path.includes('.')) {
    return { path, kind, column: undefined };
  }
  const column = columnFor(entity.$columns, path);
  if (column === undefined) {
    throw refused(entity, `no column "${path}" on ${entity.$name} to group by`);
  }
  if (!GROUP_KINDS.has(column.$meta.kind)) {
    throw refused(
      entity,
      column.$meta.kind === 'timestamptz'
        ? `"${path}" is an instant, and every row has its own — a bucket of time is { bucket }`
        : `a ${column.$meta.kind} column ("${path}") is not one value to group by`,
      column.$meta.kind === 'timestamptz'
        ? `db.${entity.$name}.aggregateBy([], { total: { fn: 'count' } }, { bucket: { on: '${path}', unit: 'day', timeZone: 'Europe/Berlin' } })`
        : undefined,
    );
  }
  return { path, kind: column.$meta.kind, column };
};

/** The whole request, judged before any statement exists or any row is read. */
export const planAggregateBy = <Row>(
  entity: EntityCore<Row>,
  spec: AggregateBySpec,
): AggregateByPlan => {
  if (!Array.isArray(spec.by)) throw refused(entity, 'the columns to group by are not a list');
  // `from`, not `map`, which skips a hole and would leave a key nobody judged.
  const keys = Array.from(spec.by, (path: unknown) => keyOf(entity, path));
  const bucket =
    spec.bucket === undefined || spec.bucket === null
      ? null
      : seriesPlanOf(entity, { ...spec.bucket, value: 'count' }, 'aggregateBy');
  if (keys.length === 0 && bucket === null) {
    throw refused(
      entity,
      'it names no column and no bucket, which is one group',
      `db.${entity.$name}.aggregate({ total: { fn: 'count' } })   # one answer over the whole chain`,
    );
  }
  const taken = new Set<string>(bucket === null ? [] : [BUCKET]);
  for (const { path } of keys) {
    if (taken.has(path)) throw refused(entity, `"${path}" would be two outputs of one row`);
    taken.add(path);
  }
  const measures = planMeasures(entity, spec.measures, 'aggregateBy');
  for (const { name } of measures) {
    if (!taken.has(name)) continue;
    throw refused(
      entity,
      `measure '${name}' has the name of ${name === BUCKET && bucket !== null ? 'the bucket' : 'a column it groups by'}, and a row answers one value per name`,
      `db.${entity.$name}.aggregateBy([…], { ${name}Total: … })   # another name for measure '${name}'`,
    );
  }
  return { keys, measures, bucket };
};

/** One group as a driver found it: its values in `plan.keys`' order, its bucket, its measures. */
export interface FoundGroup {
  readonly values: readonly unknown[];
  readonly bucket: Date | null;
  readonly measures: Readonly<Record<string, unknown>>;
}

/** A group's value as the row holds it — a `bigint()` arrives as text, a currency padded. */
export const groupKeyValue = (key: GroupKey, value: unknown): unknown => {
  if (key.column !== undefined) return groupValue(key.column, value);
  return typeof value === 'string' ? value.trim() : null;
};

const tooMany = <Row>(entity: EntityCore<Row>, plan: AggregateByPlan): EntityError => {
  const named = plan.keys.map(({ path }) => `'${path}'`).join(', ');
  const bound =
    plan.keys[0] === undefined
      ? `'${plan.bucket?.on ?? '<column>'}', 'gte', <from>`
      : `'${plan.keys[0].path}', 'in', <values>`;
  return new EntityError({
    code: 'X_INVARIANT_VIOLATED',
    cause: `${entity.$name}.aggregateBy([${named}]) matched more than ${MAX_GROUPS} groups — refused, since an answer missing its tail reads like a complete one`,
    fix: `db.${entity.$name}.andWhere(${bound}).aggregateBy([${named}], { … })   # bound the groups first, or group by fewer columns`,
  });
};

/**
 * Refuses the group past the ceiling, BEFORE a measure is folded or decoded: a driver asks as soon as
 * it holds one group too many, so what else is wrong with a group is not what the caller hears.
 */
export const assertGroupCount = <Row>(
  entity: EntityCore<Row>,
  plan: AggregateByPlan,
  groups: number,
): void => {
  if (groups > MAX_GROUPS) throw tooMany(entity, plan);
};

/**
 * The rows both drivers hand back: by bucket, then by each group column in the order given, `null`
 * last. Ordered here for `countsFrom`'s reason — a hash aggregate and a `Map` have no common order.
 */
export const groupsFrom = <Row>(
  entity: EntityCore<Row>,
  plan: AggregateByPlan,
  groups: readonly FoundGroup[],
): readonly Readonly<Record<string, unknown>>[] => {
  assertGroupCount(entity, plan, groups.length);
  const order = (left: FoundGroup, right: FoundGroup): number => {
    const byTime = (left.bucket?.getTime() ?? 0) - (right.bucket?.getTime() ?? 0);
    if (byTime !== 0) return byTime;
    for (const [index, key] of plan.keys.entries()) {
      const byValue = byGroupValue(key.kind, left.values[index], right.values[index]);
      if (byValue !== 0) return byValue;
    }
    return 0;
  };
  return [...groups].sort(order).map((group) => ({
    ...(group.bucket === null ? {} : { [BUCKET]: group.bucket }),
    ...Object.fromEntries(plan.keys.map((key, index) => [key.path, group.values[index] ?? null])),
    ...group.measures,
  }));
};

/** A repository with no `aggregateBy`: a hand-written driver, or a store under `defineDriver`. */
export const aggregateByUnsupported = (entityName: string): EntityError =>
  new EntityError({
    code: 'X_AGGREGATE_UNSUPPORTED',
    cause: `${entityName}.aggregateBy([…], { … }) reached a repository that does not implement aggregateBy(spec, args): a hand-written or defineDriver store, which the contract lets omit it`,
    fix: `db.${entityName}.countBy('<column>') / .aggregate({ … })   # one group column, or no group; or a driver that implements aggregateBy (postgresDriver(), memoryDriver())`,
  });
