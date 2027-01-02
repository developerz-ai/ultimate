// Single responsibility: the predicate TREE (`or`/`and` groups, `via` hops) as an author writes it,
// compiled into ordinary plan predicates. A node rides in `plan.where` as one `Predicate` whose `op`
// is not an `Operator`, so an executor that does not know it refuses the op rather than silently
// dropping the filter.

import { isJsonObject } from '@ultimat3/core';
import { EntityError } from './entity-error';
import { checkedPredicate, type Operator } from './operator';
import type { Predicate } from './tenancy';

/** The pseudo-columns a group is planned under — never a property, as `$search` is not. */
export const OR_PROPERTY = '$or';
export const AND_PROPERTY = '$and';

/**
 * How deep a tree may nest, counting every `or` and `via`. A scope is a handful of conditions; a
 * tree deeper than this is a generated one, and a statement whose planner time grows with it.
 */
export const MAX_PREDICATE_DEPTH = 4;

/** A column of `Row`; any string for an untyped level (a hop's inner where), never `never`. */
export type NodeColumn<Row> = unknown extends Row ? string : Extract<keyof Row, string>;

/** One leaf, as `andWhere` takes it. */
export interface PredicateLeaf<Row = unknown> {
  readonly column: NodeColumn<Row>;
  readonly op: Operator;
  readonly value?: unknown;
}

/** Any one of its members holds. `[]` holds for no row. */
export interface PredicateOr<Row = unknown> {
  readonly or: readonly PredicateNode<Row>[];
}

/** Every member holds — the conjunction an `or` member needs (`friends AND a friend's`). `[]`: all. */
export interface PredicateAnd<Row = unknown> {
  readonly and: readonly PredicateNode<Row>[];
}

/**
 * `column in (select target from entity where …)`: the row's `column` names a row of `entity`
 * matching `where`. `entity` is the target's NAME; its tenant and its soft delete apply inside.
 */
export interface PredicateVia<Row = unknown> {
  readonly via: {
    readonly column: NodeColumn<Row>;
    readonly entity: string;
    readonly target: string;
  };
  readonly where: readonly PredicateNode[];
}

/** A tree over `Row`'s columns. A `via`'s inner `where` is over the target's, typed `unknown`. */
export type PredicateNode<Row = unknown> =
  PredicateLeaf<Row> | PredicateOr<Row> | PredicateAnd<Row> | PredicateVia<Row>;

/**
 * What `andWhereNode` takes: a `PredicateNode`, or one with a `none` at any level. A type of its own,
 * so that code which handles every kind of `PredicateNode` and no other still does.
 *
 * `none`: no row of `entity` matching `where` has the row's `column` as its `target`, the parents with
 * no child, the invoices never paid. `via`'s negation, and not an `or` of it: a `NULL` in `column`
 * names nothing, so such a row is answered — `not in (select …)` would leave it out, and every row
 * with it as soon as one `target` is NULL.
 */
export type PredicateTree<Row = unknown> =
  | PredicateNode<Row>
  | { readonly or: readonly PredicateTree<Row>[] }
  | { readonly and: readonly PredicateTree<Row>[] }
  | { readonly via: PredicateVia<Row>['via']; readonly where: readonly PredicateTree[] }
  | { readonly none: PredicateVia<Row>['via']; readonly where: readonly PredicateTree[] };

declare const scopedNode: unique symbol;

/**
 * A node a `scoped()` policy produced, handed over on `@ultimat3/query`'s `RowWindow.nodes`. Typed
 * against the policy's row where it was declared, so `andWhereNode` takes it as it takes a literal
 * tree; the brand is what keeps a hand-written untyped node from passing for one.
 */
export type ScopedNode = PredicateNode & { readonly [scopedNode]: true };

/** The planned form of a hop, `via` or `none`, as `Predicate.value`. `where` is planned against the target. */
export interface ViaValue {
  readonly entity: string;
  readonly target: string;
  readonly where: readonly Predicate[];
}

/**
 * The ops a node plans to: never in `OPERATORS`, so `andWhere` cannot name one. `none` is an op of
 * its own and not a flag on `via`: an executor that knows only `via` refuses it, where an unread
 * flag would answer the opposite rows.
 */
export type NodeOperator = 'or' | 'and' | 'via' | 'none';

export const isNodeOp = (op: unknown): op is NodeOperator =>
  op === 'or' || op === 'and' || isHopOp(op);

/** Whether an op reads a second table: both are scoped, screened and settled as one thing. */
export const isHopOp = (op: unknown): op is 'via' | 'none' => op === 'via' || op === 'none';

export const isHop = (predicate: Predicate): boolean => isHopOp(predicate.op);

/** Whether a planned predicate is an `or` or an `and` group — one walk serves both. */
export const isGroup = (predicate: Predicate): boolean =>
  predicate.op === 'or' || predicate.op === 'and';

/** The refusal for a tree no driver can answer: its shape, its depth or what a `via` names. */
export const predicateNodeInvalid = (entityName: string, detail: string): EntityError =>
  new EntityError({
    code: 'X_ENTITY_PREDICATE_NODE_INVALID',
    cause: `${entityName}: andWhereNode() was handed a tree no driver can answer — ${detail}`,
    fix: `andWhereNode({ or: [{ column, op, value }, …] })   # or { via: { column, entity, target }, where: [ … ] }, { none: … } for the rows with no such row: entity is a registered entity name, column and target its declared properties, at most ${MAX_PREDICATE_DEPTH} levels deep`,
  });

const nodeOfTwoShapes = (entityName: string, shapes: readonly string[]): EntityError =>
  new EntityError({
    code: 'X_ENTITY_PREDICATE_NODE_INVALID',
    cause: `${entityName}: andWhereNode() was handed one node with ${shapes.join(' and ')}, and only one of them would be read: the rows the other keeps out would be answered`,
    fix: 'andWhereNode({ and: [{ column, op, value }, { or: [ … ] }] })   # one shape a node, side by side in an `and` where all must hold, in an `or` where any may',
  });

/** What a node is written as. `where` is the second half of a hop, and nothing beside anything else. */
const shapesOf = (node: Readonly<Record<string, unknown>>): readonly string[] => {
  const written = (key: string): boolean => node[key] !== undefined;
  const shapes = ['or', 'and', 'via', 'none'].filter(written).map((key) => `\`${key}\``);
  if (['column', 'op', 'value'].some(written)) shapes.push('a condition');
  if (written('where') && !written('via') && !written('none')) shapes.push('`where`');
  return shapes;
};

/**
 * The tree as plan predicates, its shape checked on the line the author wrote. Columns are judged
 * later, by `screenPredicates`, against the entity each level is about — a `via`'s inner level is
 * the target's, which only the registry knows.
 */
export const nodePredicate = (entityName: string, node: unknown, depth = 1): Predicate => {
  if (!isJsonObject(node)) throw predicateNodeInvalid(entityName, 'a node is not an object');
  const shapes = shapesOf(node);
  // One would be read and the other not, and what is not read keeps out no row.
  if (shapes.length > 1) throw nodeOfTwoShapes(entityName, shapes);
  const group = node['or'] !== undefined ? 'or' : node['and'] !== undefined ? 'and' : undefined;
  const hop = node['via'] !== undefined ? 'via' : node['none'] !== undefined ? 'none' : undefined;
  if ((group !== undefined || hop !== undefined) && depth > MAX_PREDICATE_DEPTH) {
    throw predicateNodeInvalid(entityName, `it nests deeper than ${MAX_PREDICATE_DEPTH} levels`);
  }
  if (group !== undefined) {
    const members = node[group];
    if (!Array.isArray(members))
      throw predicateNodeInvalid(entityName, `\`${group}\` is not a list`);
    // `from`, here and for a hop's: `map` skips a hole, and a member nobody judged is no predicate.
    const planned = Array.from(members, (each) => nodePredicate(entityName, each, depth + 1));
    return { column: group === 'or' ? OR_PROPERTY : AND_PROPERTY, op: group, value: planned };
  }
  if (hop !== undefined) return hopPredicate(entityName, hop, node[hop], node['where'], depth);
  const column = node['column'];
  if (typeof column !== 'string') throw predicateNodeInvalid(entityName, 'a leaf has no column');
  return checkedPredicate(entityName, column, node['op'], node['value']);
};

const hopPredicate = (
  entityName: string,
  op: 'via' | 'none',
  via: unknown,
  where: unknown,
  depth: number,
): Predicate => {
  const column = isJsonObject(via) ? via['column'] : undefined;
  const entity = isJsonObject(via) ? via['entity'] : undefined;
  const target = isJsonObject(via) ? via['target'] : undefined;
  if (typeof column !== 'string' || typeof entity !== 'string' || typeof target !== 'string') {
    throw predicateNodeInvalid(
      entityName,
      `\`${op}\` needs { column, entity, target }, each a string`,
    );
  }
  if (!Array.isArray(where))
    throw predicateNodeInvalid(entityName, `\`${op}.where\` is not a list`);
  const value: ViaValue = {
    entity,
    target,
    where: Array.from(where, (each) => nodePredicate(entity, each, depth + 1)),
  };
  if (op === 'none') assertDefined(entityName, value.where);
  return { column, op, value };
};

/**
 * An `undefined` under a `none` matches no row of the target, so EVERY row of the source would be
 * answered: a block list read for a person who came back undefined blocks nobody. Refused in a read
 * too, where a `via` answers no row and says as much. In a list as well: the driver reads it there as
 * NULL, which is another question than the one its author asked. An empty list is that author's word.
 */
export const assertDefined = (entityName: string, where: readonly Predicate[]): void => {
  for (const predicate of where) {
    if (isGroup(predicate)) assertDefined(entityName, orMembers(predicate));
    else if (isHop(predicate)) assertDefined(entityName, viaValue(predicate).where);
    else if (Array.isArray(predicate.value) && predicate.value.includes(undefined)) {
      throw predicateNodeInvalid(
        entityName,
        `the list for ${predicate.column} inside \`none\` holds an undefined value, so it excludes fewer rows than it names`,
      );
    } else if (predicate.value === undefined && !/^is-(not-)?null$/.test(predicate.op)) {
      throw predicateNodeInvalid(
        entityName,
        `the predicate on ${predicate.column} inside \`none\` has an undefined value, which no row matches, so every row would be answered`,
      );
    }
  }
};

/** A group's members (`or` or `and`), as planned. */
export const orMembers = (predicate: Predicate): readonly Predicate[] =>
  Array.isArray(predicate.value) ? (predicate.value as readonly Predicate[]) : [];

/** A hop's planned value. Only `nodePredicate` and `via-scope.ts` build one. */
export const viaValue = (predicate: Predicate): ViaValue => predicate.value as ViaValue;
