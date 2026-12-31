// Single responsibility: what a `none` hop may say in an `updateAll()` or a `deleteAll()`. "Every one
// with none" is every one as soon as the hop can find nobody, and there is no proving that it can: the
// next pair of conditions that contradict each other is one no list has. So a write takes the few
// forms whose own values are the row they find, and is refused every other. A read takes them all.

import { columnFor } from './column';
import { type EntityCore, SOFT_DELETE_COLUMN } from './entity';
import { EntityError } from './errors';
import { isNullish } from './is-null';
import { sameValueOfKind } from './memory-match';
import { isGroup, isHop, orMembers, viaValue } from './predicate-node';
import { operandFor } from './predicate-operand';
import { viaTarget } from './predicate-screen';
import type { Predicate } from './tenancy';
import type { AnyColumn, ColumnKind } from './types';

/** What the value itself passes: a row that holds it is a row the hop finds. `gt` and `neq` have none. */
const PASSED_BY_ITS_VALUE: ReadonlySet<string> = new Set(['eq', 'gte', 'lte']);

/**
 * The kinds a builder declares that are compared as one value. A `json()` string is read as JSON text,
 * a list by its elements, and `char` is only the currency of an amount.
 */
const ONE_VALUE: ReadonlySet<ColumnKind> = new Set<ColumnKind>([
  'uuid',
  'text',
  'integer',
  'bigint',
  'numeric',
  'boolean',
  'timestamptz',
  'date',
]);

/**
 * Whether a row written with `value` is found by it. The row holds what the column's parser answers,
 * which `url()` (the scheme) and `timestamp()` (microseconds) make another value, and the hop compares
 * what the drivers read of the operand. Both are asked here rather than known here, so a column that
 * stores its values some other way is refused, whoever declares it.
 */
const foundByItself = (
  entity: EntityCore,
  column: string,
  { $meta, $parse }: AnyColumn,
  value: unknown,
): boolean => {
  if (isNullish(value) || !ONE_VALUE.has($meta.kind)) return false;
  try {
    const held: unknown = $parse(value);
    const asked = operandFor(entity, { column, op: 'eq', value });
    return asked.op === 'eq' && sameValueOfKind($meta.kind, held, asked.value);
  } catch {
    // Either refusal is a value no row is found by, and the write is refused for it.
    return false;
  }
};

/** Why `leaf` may name no row of `entity`, or `undefined`: one that holds what it says is found. */
const unsureOf = (entity: EntityCore, { column, op, value }: Predicate): string | undefined => {
  const asked = `${entity.$name}.${column}`;
  const declared = columnFor(entity.$columns, column);
  if (declared === undefined) return `${asked} is a part of a column`;
  if (op === 'is-not-null') return undefined;
  if (op === 'is-null') {
    return declared.$meta.notNull ? `${asked} is asked for NULL and takes none` : undefined;
  }
  const list = op === 'in' && Array.isArray(value) ? value : undefined;
  if (list?.length === 0) return `${asked} is asked for with an empty list`;
  if (list === undefined && !PASSED_BY_ITS_VALUE.has(op)) return `${asked} is asked for with ${op}`;
  return (list ?? [value]).every((one) => foundByItself(entity, column, declared, one))
    ? undefined
    : `${asked} is asked for with ${op} and a value the column does not hold as it is written`;
};

/** Why `hop`, a `none`, may find no row at all, or `undefined`. */
const unsureHop = (source: EntityCore, hop: Predicate): string | undefined => {
  const target = viaTarget(source, hop);
  const { target: linked, where } = viaValue(hop);
  // Compared once already, so a second condition can contradict the first: by the hop, by the read.
  const compared = new Set([linked, ...(target.$softDelete ? [SOFT_DELETE_COLUMN] : [])]);
  for (const inner of where) {
    if (isGroup(inner) || isHop(inner)) return `there is an \`${inner.op}\` over ${target.$name}`;
    if (compared.has(inner.column)) {
      return `${target.$name}.${inner.column} is compared twice, and the hop compares its target and a soft delete itself`;
    }
    compared.add(inner.column);
    const unsure = unsureOf(target, inner);
    if (unsure !== undefined) return unsure;
  }
  return undefined;
};

/** `inHop`: whether a `via` stands above, whose own `where` decides which rows a `none` is asked of. */
const firstUnsure = (
  entity: EntityCore,
  where: readonly Predicate[],
  inHop = false,
): string | undefined => {
  for (const predicate of where) {
    let unsure: string | undefined;
    if (isGroup(predicate)) {
      unsure = firstUnsure(entity, orMembers(predicate), inHop);
    } else if (predicate.op === 'none') {
      unsure = inHop ? 'it stands under a `via`' : unsureHop(entity, predicate);
    } else if (isHop(predicate)) {
      unsure = firstUnsure(viaTarget(entity, predicate), viaValue(predicate).where, true);
    }
    if (unsure !== undefined) return unsure;
  }
  return undefined;
};

/**
 * The refusal of a write over a `none` that may find no row, or `undefined`. `where` is planned: its
 * columns are declared. The `fix` keeps the chain as `where(…)` and spells no part of the tree, since a
 * part written out is a tree with the rest dropped.
 */
export const noneRefused = <Row>(
  source: EntityCore<Row>,
  verb: 'updateAll' | 'deleteAll',
  where: readonly Predicate[],
): EntityError | undefined => {
  const unsure = firstUnsure(source as EntityCore, where);
  if (unsure === undefined) return undefined;
  const write = `db.${source.$name}.where({ ${source.$primaryKey.join(', ')} }).${verb}(${verb === 'updateAll' ? 'patch' : ''})`;
  return new EntityError({
    code: 'X_WRITE_UNFILTERED',
    cause: `${source.$name}.where(…).${verb}() — in its none hop ${unsure}. Such a hop may find no row, and then the write would reach every one the rest of the chain matches`,
    fix: `db.${source.$name}.where(…).all()   # where(…) is the whole refused chain, its none hop too. Look at the rows it answers, then ${write} for each one that is meant. In a write a none hop takes eq, in, gte, lte, is-null and is-not-null, a column once, each with a value the column holds as it is written`,
  });
};
