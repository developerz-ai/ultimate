// Single responsibility: the `none` hop of a write that can find no row whatever the tables hold.
// "Every one with none" is every one then: `{ none: likes, where: [userId in ['me']] }` deletes them
// all. Whether a leaf can match is the drivers' own reading (`operandFor`), never a list of operators.

import type { EntityCore } from './entity';
import { EntityError } from './errors';
import { isNullish } from './is-null';
import { isGroup, isHop, orMembers, viaValue } from './predicate-node';
import { operandFor, operandKind } from './predicate-operand';
import { viaTarget } from './predicate-screen';
import type { Predicate } from './tenancy';

/** Operators `NULL` answers with unknown, which is no match, whatever the row holds. */
const UNKNOWN_OF_NULL: ReadonlySet<string> = new Set(['gt', 'gte', 'lt', 'lte', 'like']);

const isEmptyList = (value: unknown): boolean => Array.isArray(value) && value.length === 0;

/** Whether no row can match `leaf`, in both drivers: `none-blind.live.test.ts` holds it to them. */
const matchesNoRow = (entity: EntityCore, leaf: Predicate): boolean => {
  const { op, value } = operandFor(entity, leaf);
  if (op === 'in') return !Array.isArray(value) || value.length === 0;
  if (UNKNOWN_OF_NULL.has(op)) return isNullish(value);
  if (op === 'has-key') return typeof value !== 'string';
  // A NULL is equal to no element: a list of them shares none, and none contains a list with one.
  if (op === 'overlaps') return !Array.isArray(value) || value.every(isNullish);
  if (op === 'contains') return Array.isArray(value) ? value.some(isNullish) : isNullish(value);
  return false;
};

/** What finds nothing: a leaf over `entity`'s columns, or an `or` with no member. */
interface Culprit {
  readonly entity: EntityCore;
  readonly leaf: Predicate;
  /** The hops on the way to it, the write's own first. */
  readonly path: readonly Predicate[];
}

/**
 * What leaves this level nothing to find, or `undefined`. Every member of a level must hold, and one
 * member of an `or`: so an empty list there leaves the other arms, by its author's own word. A value
 * no row can match is a mistake wherever it stands, as `neq` beside it is (`exceptsNoRow`): the rows
 * it was to spare would go. A `none` in here is not looked into: what it cannot find narrows the write.
 */
const culpritIn = (
  entity: EntityCore,
  where: readonly Predicate[],
  path: readonly Predicate[],
): Culprit | undefined => {
  for (const predicate of where) {
    if (predicate.op === 'none') continue;
    if (predicate.op === 'or') {
      const arms = orMembers(predicate).map((arm) => culpritIn(entity, [arm], path));
      const mistake = arms.find((arm) => arm !== undefined && !isEmptyList(arm.leaf.value));
      if (mistake !== undefined) return mistake;
      if (arms.every((arm) => arm !== undefined)) {
        return arms[0] ?? { entity, leaf: predicate, path };
      }
      continue;
    }
    const found =
      predicate.op === 'and'
        ? culpritIn(entity, orMembers(predicate), path)
        : isHop(predicate)
          ? culpritIn(viaTarget(entity, predicate), viaValue(predicate).where, [...path, predicate])
          : matchesNoRow(entity, predicate)
            ? { entity, leaf: predicate, path }
            : undefined;
    if (found !== undefined) return found;
  }
  return undefined;
};

/** The first `none` of the write, in any group and past any `via`, that can find no row. */
const blindNone = (
  entity: EntityCore,
  where: readonly Predicate[],
  path: readonly Predicate[] = [],
): Culprit | undefined => {
  for (const predicate of where) {
    const found = isGroup(predicate)
      ? blindNone(entity, orMembers(predicate), path)
      : isHop(predicate)
        ? (predicate.op === 'none' ? culpritIn : blindNone)(
            viaTarget(entity, predicate),
            viaValue(predicate).where,
            [...path, predicate],
          )
        : undefined;
    if (found !== undefined) return found;
  }
  return undefined;
};

/** The tree as its author writes it, the hops on the way to `inner` and nothing beside them. */
const spelled = (path: readonly Predicate[], inner: string): string =>
  path.reduceRight((within, hop) => {
    const { entity, target } = viaValue(hop);
    return `{ ${hop.op}: { column: '${hop.column}', entity: '${entity}', target: '${target}' }, where: [${within}] }`;
  }, inner);

/** `where` is planned: its columns are declared, and an operand no driver reads was refused. */
export const noneOfNoRow = <Row>(
  source: EntityCore<Row>,
  verb: 'updateAll' | 'deleteAll',
  where: readonly Predicate[],
): EntityError | undefined => {
  const found = blindNone(source as EntityCore, where);
  if (found === undefined) return undefined;
  const { entity, leaf, path } = found;
  const names = `${entity.$name}.${leaf.column}`;
  const kind = String(operandKind(entity, leaf.column));
  const what =
    leaf.op === 'or'
      ? `an \`or\` over ${entity.$name} has no member`
      : isEmptyList(leaf.value)
        ? `${names} is asked for with ${leaf.op} and an empty list`
        : `${names} is asked for with ${leaf.op} and a value no ${kind} column answers it for`;
  const list = leaf.op === 'in' || Array.isArray(leaf.value);
  const inner = leaf.op === 'or' ? 'leaf' : `{ column: '${leaf.column}', op: '${leaf.op}', value }`;
  const check =
    leaf.op === 'or' || isEmptyList(leaf.value)
      ? 'only with something in the list. Where every row the rest matches is meant, leave the none hop out'
      : `pass ${list ? 'a list with a value' : 'a value'} ${kind === 'undefined' ? 'the column' : `a ${kind} column`} can hold: check it where it enters, before the write`;
  return new EntityError({
    code: 'X_WRITE_UNFILTERED',
    cause: `${source.$name}.where(…).${verb}() — inside its none hop ${what}, so no row is found there and the write would reach every one the rest of the chain matches`,
    fix: `db.${source.$name}.andWhereNode(${spelled(path, inner)})   # ${check}`,
  });
};
