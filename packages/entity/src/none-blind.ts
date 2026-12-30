// Single responsibility: the `none` hop of a write that can find no row whatever the tables hold.
// "Every one with none" is every one then: `{ none: likes, where: [userId in ['me']] }` deletes them
// all. Whether a leaf can match is the drivers' own reading (`operandFor`), never a list of operators.

import { columnFor } from './column';
import type { EntityCore } from './entity';
import { EntityError } from './errors';
import { isNullish } from './is-null';
import { equalsNoValue } from './operand-value';
import { isGroup, isHop, orMembers, viaValue } from './predicate-node';
import { operandFor, operandKind } from './predicate-operand';
import { viaTarget } from './predicate-screen';
import type { Predicate } from './tenancy';

/** Operators `NULL` answers with unknown, which is no match, whatever the row holds. */
const UNKNOWN_OF_NULL: ReadonlySet<string> = new Set(['gt', 'gte', 'lt', 'lte', 'like']);

const isEmptyList = (value: unknown): boolean => Array.isArray(value) && value.length === 0;

const takesNoNull = (entity: EntityCore, column: string): boolean =>
  columnFor(entity.$columns, column)?.$meta.notNull === true;

/** Whether no row can match `leaf`, in both drivers: `none-blind.live.test.ts` holds it to them. */
const matchesNoRow = (entity: EntityCore, leaf: Predicate): boolean => {
  const { op, value } = operandFor(entity, leaf);
  // An id that came back null, asked of a column that takes none.
  if (op === 'is-null' || (op === 'eq' && value === null)) return takesNoNull(entity, leaf.column);
  if (op === 'in') {
    return !Array.isArray(value) || value.length === 0
      ? true
      : takesNoNull(entity, leaf.column) && value.every(isNullish);
  }
  if (UNKNOWN_OF_NULL.has(op)) return isNullish(value);
  if (op === 'has-key') return typeof value !== 'string';
  // A NULL is equal to no element: a list of them shares none, and none contains a list with one.
  if (op === 'overlaps') return !Array.isArray(value) || value.every(isNullish);
  if (op === 'contains') return Array.isArray(value) ? value.some(isNullish) : isNullish(value);
  return false;
};

/** Whether every row matches `leaf`, whatever it holds. */
const matchesEveryRow = (entity: EntityCore, { column, op, value }: Predicate): boolean => {
  if (op === 'neq' && equalsNoValue(operandKind(entity, column), value)) return true;
  return takesNoNull(entity, column) && (op === 'is-not-null' || (op === 'neq' && value === null));
};

/** Where a proof ended: a leaf, a group with no member, or a hop that names no filter at all. */
interface Culprit {
  readonly entity: EntityCore;
  readonly leaf: Predicate | undefined;
  /** The hops on the way to it, the write's own first. */
  readonly path: readonly Predicate[];
}

/** Two proofs over one row, each the other's opposite past a `none`: no row matches, every row does. */
type Claim = 'no row' | 'every row';

/** `predicate` as `claim` says, whatever the tables hold, or `undefined`: it is not proven. */
const proven = (
  claim: Claim,
  entity: EntityCore,
  predicate: Predicate,
  path: readonly Predicate[],
): Culprit | undefined => {
  if (isGroup(predicate)) {
    const members = orMembers(predicate);
    // An `or` holds for nobody when no arm does, an `and` for everybody when every member does.
    const takesAll = (predicate.op === 'or') === (claim === 'no row');
    return takesAll
      ? allProven(claim, entity, members, path, predicate)
      : anyProven(claim, entity, members, path);
  }
  if (isHop(predicate)) {
    const target = viaTarget(entity, predicate);
    const { where } = viaValue(predicate);
    const below = [...path, predicate];
    // Nothing to find: no row has one, and every row has none.
    if ((predicate.op === 'none') === (claim === 'every row')) {
      return anyProven('no row', target, where, below);
    }
    // Every row to find is no proof, since a row may have no related one. It finds itself.
    return findsItself(entity, target, predicate)
      ? allProven('every row', target, where, below, undefined)
      : undefined;
  }
  const holds = claim === 'no row' ? matchesNoRow : matchesEveryRow;
  return holds(entity, predicate) ? { entity, leaf: predicate, path } : undefined;
};

const anyProven = (
  claim: Claim,
  entity: EntityCore,
  where: readonly Predicate[],
  path: readonly Predicate[],
): Culprit | undefined => {
  for (const predicate of where) {
    const found = proven(claim, entity, predicate, path);
    if (found !== undefined) return found;
  }
  return undefined;
};

/** `itself` is what an empty list of members leaves to name. */
const allProven = (
  claim: Claim,
  entity: EntityCore,
  where: readonly Predicate[],
  path: readonly Predicate[],
  itself: Predicate | undefined,
): Culprit | undefined => {
  const found = where.map((predicate) => proven(claim, entity, predicate, path));
  if (!found.every((one) => one !== undefined)) return undefined;
  return found[0] ?? { entity, leaf: itself, path };
};

/** A hop from a column to that same column of the same table: a row there is its own related row. */
const findsItself = (entity: EntityCore, target: EntityCore, hop: Predicate): boolean =>
  target.$name === entity.$name &&
  viaValue(hop).target === hop.column &&
  takesNoNull(entity, hop.column);

/**
 * The first thing in the write's filter that makes it reach rows it was written to spare. `nones` is
 * how many `none` stand above, and its parity is the direction: what finds too little widens the write
 * under an odd number of them, and what finds too much under an even one.
 *
 * - A `none` under an even number that every row passes excludes nobody.
 * - A value no column answers is a mistake wherever it widens, in an arm of an `or` as well. An empty
 *   list is its author's word there: the other arms still find, and the rule above has the rest.
 *
 * Outside every `none` a leaf is `exceptsNoRow`'s, and past a `via` alone it is what it always was.
 */
const widening = (
  entity: EntityCore,
  where: readonly Predicate[],
  path: readonly Predicate[] = [],
): Culprit | undefined => {
  const nones = path.filter(({ op }) => op === 'none').length;
  for (const predicate of where) {
    if (predicate.op === 'none' && nones % 2 === 0) {
      const found = proven('every row', entity, predicate, path);
      if (found !== undefined) return found;
    }
    const found = isGroup(predicate)
      ? widening(entity, orMembers(predicate), path)
      : isHop(predicate)
        ? widening(viaTarget(entity, predicate), viaValue(predicate).where, [...path, predicate])
        : nones > 0 && isMistake(entity, predicate, nones % 2 === 1)
          ? { entity, leaf: predicate, path }
          : undefined;
    if (found !== undefined) return found;
  }
  return undefined;
};

const isMistake = (entity: EntityCore, leaf: Predicate, findsTooLittle: boolean): boolean =>
  findsTooLittle
    ? !isEmptyList(leaf.value) && matchesNoRow(entity, leaf)
    : leaf.op === 'neq' && matchesEveryRow(entity, leaf);

/** The tree as its author writes it, the hops on the way to `inner` and nothing beside them. */
const spelled = (path: readonly Predicate[], inner: string): string =>
  path.reduceRight((within, hop) => {
    const { entity, target } = viaValue(hop);
    return `{ ${hop.op}: { column: '${hop.column}', entity: '${entity}', target: '${target}' }, where: [${within}] }`;
  }, inner);

/** The value to pass in the leaf's place, in words. */
const holdable = (entity: EntityCore, { column, op, value }: Predicate): string => {
  const kind = operandKind(entity, column);
  const of = kind === undefined ? 'the column' : `a ${kind} column`;
  return `${op === 'in' || Array.isArray(value) ? 'a list with a value' : 'a value'} ${of} can hold`;
};

/**
 * What the fix of a refused filter says of the `where(…)` it opens with. Spelled as a chain of its own,
 * the call would write what the others kept out; with the `…` in it, it does not run as it is.
 */
export const REST_KEPT = 'where(…) is the rest of the refused chain, kept';

const LEAVE_OUT =
  'only with something in the list. Where every row the rest matches is meant, leave the none hop out';

/** `where` is planned: its columns are declared, and an operand no driver reads was refused. */
export const noneOfNoRow = <Row>(
  source: EntityCore<Row>,
  verb: 'updateAll' | 'deleteAll',
  where: readonly Predicate[],
): EntityError | undefined => {
  const found = widening(source as EntityCore, where);
  if (found === undefined) return undefined;
  const { entity, leaf, path } = found;
  const refused = (what: string, inner: string, check: string): EntityError =>
    new EntityError({
      code: 'X_WRITE_UNFILTERED',
      cause: `${source.$name}.where(…).${verb}() — inside its none hop ${what}, so the hop spares no row it was written to spare and the write would reach them with the rest of the chain`,
      fix: `db.${source.$name}.where(…).andWhereNode(${spelled(path, inner)})   # ${REST_KEPT}: ${check}`,
    });
  if (leaf === undefined) {
    return refused(
      `every row of ${entity.$name} finds itself`,
      'leaf',
      'a filter some of its rows do not pass. Where every row the rest matches is meant, leave the none hop out',
    );
  }
  if (isGroup(leaf)) {
    const what = `an \`${leaf.op}\` over ${entity.$name} has no member`;
    return refused(what, 'leaf', LEAVE_OUT);
  }
  const asked = `${entity.$name}.${leaf.column} is asked for with ${leaf.op} and`;
  const inner = `{ column: '${leaf.column}', op: '${leaf.op}', value }`;
  if (isEmptyList(leaf.value)) return refused(`${asked} an empty list`, inner, LEAVE_OUT);
  return refused(
    `${asked} a value no ${String(operandKind(entity, leaf.column))} column answers it for`,
    inner,
    `pass ${holdable(entity, leaf)}: check it where it enters, before the write`,
  );
};
