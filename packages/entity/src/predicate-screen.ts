// Single responsibility: refuse, at plan time, a predicate no driver can answer, so the refusal
// never depends on whether a table holds rows (memory once answered `[]` where Postgres refused;
// a whole money value has no column to compare). A predicate TREE is screened level by level,
// each against the entity it is about.

import { columnFor } from './column';
import { kindOf } from './cursor';
import type { EntityCore } from './entity';
import { type EntityError, invariantViolated } from './errors';
import { isOperator, operatorUnknown } from './operator';
import {
  assertDefined,
  isGroup,
  isHop,
  orMembers,
  predicateNodeInvalid,
  viaValue,
} from './predicate-node';
import { settledOperand } from './predicate-operand';
import { getEntity } from './registry';
import { sealedFields } from './sealed';
import type { Predicate } from './tenancy';

/** A NULL test on a whole money property asks about its amount (`pg-sql.ts` `nullTestPath`). */
const isNullTest = (predicate: Predicate): boolean =>
  predicate.op === 'is-null' ||
  predicate.op === 'is-not-null' ||
  ((predicate.op === 'eq' || predicate.op === 'neq') && predicate.value === null);

/** `inNone`: whether a `none` hop stands above this level. */
export const screenPredicates = <Row>(
  entity: EntityCore<Row>,
  where: readonly Predicate[],
  inNone = false,
): void => {
  for (const predicate of where) {
    if (isGroup(predicate)) {
      screenPredicates(entity, orMembers(predicate), inNone);
      continue;
    }
    if (isHop(predicate)) {
      screenVia(entity, predicate, inNone);
      continue;
    }
    if (!isOperator(predicate.op)) {
      throw operatorUnknown(entity.$name, predicate.column, predicate.op);
    }
    // An undeclared column is refused HERE, for both drivers: Postgres could never resolve it
    // (`physicalName`), and memory read it off the row as NULL — rows in one, a refusal in the other.
    // `matches` names `SEARCH_PROPERTY`, which is not a column by design.
    const [property = predicate.column, part] = predicate.column.split('.');
    if (predicate.op !== 'matches' && columnFor(entity.$columns, property) === undefined) {
      throw invariantViolated(
        entity.$name,
        'column',
        `no column "${predicate.column}" — pick from: ${Object.keys(entity.$columns).join(', ')}`,
      );
    }
    // A part no `money()` column has (`physicalName`'s refusal, word for word): memory read it off a
    // `json()` value, or found none, and answered rows for a predicate Postgres never could.
    if (part !== undefined && kindOf(entity, predicate.column) === undefined) {
      throw invariantViolated(entity.$name, property, `${property} has no part "${part}"`);
    }
    const column = columnFor(entity.$columns, predicate.column);
    if (column?.$meta.kind === 'money' && !isNullTest(predicate)) {
      const property = predicate.column;
      throw invariantViolated(
        entity.$name,
        property,
        `${property} is money: name ${property}.minor or ${property}.currency`,
      );
    }
  }
};

/**
 * The entity a `via` reads, resolved from the registry by NAME. Exported for the two places that
 * compile one: the subselect is built against this entity's own table, columns and soft delete.
 */
export const viaTarget = (source: EntityCore, predicate: Predicate): EntityCore => {
  const { entity: name } = viaValue(predicate);
  const target = getEntity(name)?.core;
  if (target === undefined) {
    throw predicateNodeInvalid(source.$name, `via names entity '${name}', which is not registered`);
  }
  return target;
};

/**
 * The filter with every `json()` operand as the one value it is sent as (`settledOperand`), at every
 * depth and past a hop. A plan holds nothing else, so no guard, count or statement made from it asks
 * the caller's object again. `lost` is a write's refusal of an operand with an object that lost every key.
 */
export const settledWhere = (
  entity: EntityCore,
  where: readonly Predicate[],
  lost?: (entity: EntityCore, leaf: Predicate, emptied: string) => EntityError,
): readonly Predicate[] =>
  where.map((leaf) => {
    if (isGroup(leaf)) return { ...leaf, value: settledWhere(entity, orMembers(leaf), lost) };
    if (!isHop(leaf)) {
      return settledOperand(entity, leaf, lost && ((each, emptied) => lost(entity, each, emptied)));
    }
    const hop = viaValue(leaf);
    return {
      ...leaf,
      value: { ...hop, where: settledWhere(viaTarget(entity, leaf), hop.where, lost) },
    };
  });

/** What a hop's column is compared as. `undefined` for a whole amount, which is several columns. */
const comparedAs = (entity: EntityCore, column: string): string | undefined => {
  const meta = columnFor(entity.$columns, column)?.$meta;
  if (meta === undefined || meta.kind === 'money') return undefined;
  if (meta.kind === 'array') return `array of ${meta.element?.$meta.kind ?? 'text'}`;
  return meta.kind === 'bigint' ? 'integer' : meta.kind;
};

/**
 * A hop under a `none` compares two columns of one kind. A text and a uuid have no `=` on Postgres,
 * which refuses the statement, and in memory no row is found, so every row is answered and a write
 * takes them all. A date and an instant have one that the session's time zone decides. A `via` alone
 * finds nothing where kinds differ, and keeps the answer it shipped with.
 */
const assertOneKind = (source: EntityCore, target: EntityCore, hop: Predicate): void => {
  const to = viaValue(hop).target;
  const kind = comparedAs(source, hop.column);
  if (kind !== undefined && kind === comparedAs(target, to)) return;
  const said = (owner: EntityCore, column: string): string =>
    `${owner.$name}.${column} (${columnFor(owner.$columns, column)?.$meta.kind ?? 'no column'})`;
  throw predicateNodeInvalid(
    source.$name,
    `${hop.op} compares ${said(source, hop.column)} with ${said(target, to)}, and a none hop takes two columns of one kind, integer and bigint being one`,
  );
};

/**
 * A `via` names two declared columns, neither of them sealed — a sealed value is ciphertext and the
 * hop would compare it to a plaintext the source never stores — and its inner level is screened as
 * the target's. Sealed columns are refused INSIDE it too: the target's sealing seam is not on this
 * read, so nothing would rewrite them.
 */
const screenVia = <Row>(entity: EntityCore<Row>, predicate: Predicate, inNone: boolean): void => {
  const source = entity as EntityCore;
  const target = viaTarget(source, predicate);
  const { target: targetColumn, where } = viaValue(predicate);
  const named = (owner: EntityCore, column: string): void => {
    if (columnFor(owner.$columns, column) === undefined) {
      throw predicateNodeInvalid(
        source.$name,
        `via names ${owner.$name}.${column}, no declared column`,
      );
    }
    if (sealedFields(owner).some((field) => field.property === column)) {
      throw predicateNodeInvalid(
        source.$name,
        `via names ${owner.$name}.${column}, a sealed column`,
      );
    }
  };
  named(source, predicate.column);
  named(target, targetColumn);
  const negated = inNone || predicate.op === 'none';
  if (negated) {
    assertOneKind(source, target, predicate);
    // Here as well as where a tree is written: `count({ where })` is handed one that is planned already.
    assertDefined(source.$name, where);
  }
  for (const column of leafColumns(where)) named(target, column);
  screenPredicates(target, where, negated);
};

/** Every real column a level names, through its `or` groups but not into a nested `via`. */
const leafColumns = (where: readonly Predicate[]): readonly string[] =>
  where.flatMap((predicate) =>
    isGroup(predicate)
      ? leafColumns(orMembers(predicate))
      : isHop(predicate)
        ? [predicate.column]
        : [predicate.column.split('.')[0] ?? predicate.column],
  );
