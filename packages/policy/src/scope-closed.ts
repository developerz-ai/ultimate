// Single responsibility: a scope as it is handed to a read. Frozen at every depth, and closed: a
// comparison the caller has no value for (`actor?.orgId` of somebody in no org) admits no row, wherever in
// the tree it stands. All but `neq`, which every reader answers alike and a released app may show.

import type { ScopeNode } from './scope';

/** The operators that compare. An unknown one is not closed over: the read refuses it by name. */
const COMPARES: ReadonlySet<string> = new Set(['eq', 'neq', 'in', 'gt', 'gte', 'lt', 'lte']);

/** Whether a node compares anything to `undefined`, itself or below. */
const lacksValue = (node: ScopeNode): boolean => {
  if ('or' in node) return node.or.some(lacksValue);
  if ('and' in node) return node.and.some(lacksValue);
  if ('where' in node) return node.where.some(lacksValue);
  if (!COMPARES.has(node.op)) return false;
  return node.value === undefined || (Array.isArray(node.value) && node.value.includes(undefined));
};

/**
 * A `none` hop, which is no scope node and which entity's tree has: past the type, "no block matches"
 * is true of every row once the block's own condition matches none. So a missing value below it closes
 * the hop itself, and a rewrite below it never hides from entity the `undefined` it refuses there.
 */
const negated = (node: ScopeNode, each: (one: ScopeNode) => ScopeNode): ScopeNode => {
  const { where } = node as { readonly where?: unknown };
  // No list at all is the read's to refuse, by name.
  if (!Array.isArray(where)) return Object.freeze({ ...node });
  const below: readonly ScopeNode[] = where;
  if (below.some(lacksValue)) return Object.freeze({ or: Object.freeze([]) });
  return Object.freeze({ ...node, where: Object.freeze(below.map(each)) });
};

/**
 * `node` closed and frozen: a caller still holding the tree cannot edit the read. `sayUnequal` hears each
 * `neq` that had no value. It is handed on as it is, every row that has one: "not mine" on a public page
 * reads that way today, and an empty page is a break. Closing it like the others is the next major's.
 */
export const closedNode = (node: ScopeNode, sayUnequal: (column: string) => void): ScopeNode => {
  const each = (one: ScopeNode): ScopeNode => closedNode(one, sayUnequal);
  if ('or' in node) return Object.freeze({ or: Object.freeze(node.or.map(each)) });
  if ('and' in node) return Object.freeze({ and: Object.freeze(node.and.map(each)) });
  if ('via' in node) {
    return Object.freeze({
      via: Object.freeze({ ...node.via }),
      where: Object.freeze(node.where.map(each)),
    });
  }
  if ('none' in node) return negated(node, each);
  // The list may be a fact of the actor, which changes while the read is on its way.
  if (Array.isArray(node.value)) {
    const value = Object.freeze(node.value.filter((one) => one !== undefined));
    return Object.freeze({ ...node, value });
  }
  if (node.op === 'neq' && node.value === undefined) sayUnequal(node.column);
  // SQL reads `= undefined` as no row and a live screen's matcher as `is null`. Said as the empty list it
  // is no row to every reader. A written `null` is a value.
  else if (node.value === undefined && COMPARES.has(node.op)) {
    return Object.freeze({ column: node.column, op: 'in', value: Object.freeze([]) });
  }
  return Object.freeze({ ...node });
};
