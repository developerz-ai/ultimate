// Single responsibility: a scope as it is handed to a read. Frozen at every depth, and closed: a
// comparison the caller has no value for (`actor?.orgId` of somebody in no org) admits no row, wherever in
// the tree it stands. All but `neq`, which every reader answers alike and a released app may show.

import { PolicyError } from './errors';
import type { ScopeAnd, ScopeNode, ScopeOr, ScopeVia } from './scope';

/** The operators that compare. An unknown one is not closed over: the read refuses it by name. */
const COMPARES: ReadonlySet<string> = new Set(['eq', 'neq', 'in', 'gt', 'gte', 'lt', 'lte']);

/** Written, that is. A key that says `undefined` says nothing. */
const has = (node: ScopeNode, key: string): boolean => Reflect.get(node, key) !== undefined;
const isOr = (node: ScopeNode): node is ScopeOr => has(node, 'or');
const isAnd = (node: ScopeNode): node is ScopeAnd => has(node, 'and');
const isVia = (node: ScopeNode): node is ScopeVia => has(node, 'via');
/** Either hop, `none` past the type: what is below it is in `where`. */
const isHop = (node: ScopeNode): node is ScopeVia => has(node, 'where');

/**
 * Typed as any one of them, a literal of two compiles: `{ column, op, value, or: […] }`. One would be handed
 * down and the other not, so the read would answer the rows it was there to keep out. Entity refuses the same
 * node by its own code; a list in memory and a live screen have only this.
 */
function assertOneShape(node: ScopeNode): void {
  const shapes = ['or', 'and', 'via', 'none'].filter((key) => has(node, key));
  const named = shapes.map((key) => `\`${key}\``);
  if (['column', 'op', 'value'].some((key) => has(node, key))) named.push('a condition');
  if (has(node, 'where') && !isVia(node) && !has(node, 'none')) named.push('`where`');
  if (named.length < 2) return;
  throw new PolicyError({
    code: 'X_POLICY_PREDICATE_NON_ANSWER',
    cause: `a scope returned one node of two shapes, ${named.join(' and ')}: only one of them would be read, and the rows the other keeps out would be answered`,
    fix: 'scoped(rule, (actor) => [{ and: [{ column, op, value }, { or: [ … ] }] }])   // one shape a node, side by side in an `and` where all must hold, in an `or` where any may',
  });
}

/**
 * Whether a value is missing, itself or anywhere inside: `{ org: undefined }` is sent as `{}`, another
 * question than the one asked. An object that writes its own JSON (a `Date`, a library's) is its own business.
 * `seen` is the bound: each object is looked into once, so a cycle ends.
 */
const missing = (value: unknown): boolean => {
  const seen = new Set<object>();
  const waiting: unknown[] = [value];
  while (waiting.length > 0) {
    const one = waiting.pop();
    if (one === undefined) return true;
    if (typeof one !== 'object' || one === null || seen.has(one)) continue;
    seen.add(one);
    if (ArrayBuffer.isView(one) || typeof Reflect.get(one, 'toJSON') === 'function') continue;
    // One by one: a list spread into a call is as many arguments as it has members. And a list by its places:
    // a hole is no value of the object, and is sent as `null` all the same.
    for (const each of Array.isArray(one) ? one : Object.values(one)) waiting.push(each);
  }
  return false;
};

/** Whether a node compares anything to a value that is missing, itself or below. */
const lacksValue = (node: ScopeNode): boolean => {
  if (isOr(node)) return node.or.some(lacksValue);
  if (isAnd(node)) return node.and.some(lacksValue);
  if (isHop(node)) return node.where.some(lacksValue);
  if (!COMPARES.has(node.op)) return false;
  return missing(node.value);
};

/** A node the type does not have, frozen for the read that does. */
const past = (node: object): ScopeNode => Object.freeze(node) as ScopeNode;

/**
 * A `none` hop, which is no scope node and which entity's tree has: past the type, "no block matches"
 * is true of every row once the block's own condition matches none. So a missing value below it closes
 * the hop itself, and a rewrite below it never hides from entity the `undefined` it refuses there.
 */
const negated = (node: ScopeNode, each: (one: ScopeNode) => ScopeNode): ScopeNode => {
  const { none, where } = node as { readonly none?: unknown; readonly where?: unknown };
  // The hop's own names are the caller's object: a copy, as `via` is, or an edit after this moves the read.
  const hop = typeof none === 'object' && none !== null ? Object.freeze({ ...none }) : none;
  // No list at all is the read's to refuse, by name.
  if (!Array.isArray(where)) return past({ none: hop });
  const below: readonly ScopeNode[] = where;
  if (below.some(lacksValue)) return Object.freeze({ or: Object.freeze([]) });
  return past({ none: hop, where: Object.freeze(below.map(each)) });
};

/**
 * `node` closed and frozen: a caller still holding the tree cannot edit the read. `sayUnequal` hears each
 * `neq` that had no value. It is handed on as it is, every row that has one: "not mine" on a public page
 * reads that way today, and an empty page is a break. Closing it like the others is the next major's.
 */
export const closedNode = (node: ScopeNode, sayUnequal: (column: string) => void): ScopeNode => {
  assertOneShape(node);
  const each = (one: ScopeNode): ScopeNode => closedNode(one, sayUnequal);
  if (isOr(node)) return Object.freeze({ or: Object.freeze(node.or.map(each)) });
  if (isAnd(node)) return Object.freeze({ and: Object.freeze(node.and.map(each)) });
  if (isVia(node)) {
    return Object.freeze({
      via: Object.freeze({ ...node.via }),
      where: Object.freeze(node.where.map(each)),
    });
  }
  if (has(node, 'none')) return negated(node, each);
  if (node.op === 'neq' && node.value === undefined) sayUnequal(node.column);
  // SQL reads `= undefined` as no row and a live screen's matcher as `is null`. Said as the empty list it
  // is no row to every reader. A written `null` is a value. `in` alone asks member by member, so it alone
  // goes on without the missing one: any other operator's list is one value, and a shorter one is another.
  else if (
    lacksValue(node) &&
    node.op !== 'neq' &&
    !(node.op === 'in' && Array.isArray(node.value))
  ) {
    return Object.freeze({ column: node.column, op: 'in', value: Object.freeze([]) });
  }
  // Its three keys and no other: `and: undefined` beside them reads as a group to who asks `'and' in node`.
  const { column, op } = node;
  if (!('value' in node)) return Object.freeze({ column, op });
  if (!Array.isArray(node.value)) return Object.freeze({ column, op, value: node.value });
  // Copied: the list may be a fact of the actor, which changes while the read is on its way.
  const list: readonly unknown[] = node.value;
  const value = op === 'in' ? list.filter((one) => !missing(one)) : [...list];
  return Object.freeze({ column, op, value: Object.freeze(value) });
};
