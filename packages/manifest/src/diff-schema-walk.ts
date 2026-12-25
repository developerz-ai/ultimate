// What every step of one schema comparison shares: whose side it is judged from, what was already
// answered, and how much work that took. A union is compared arm against arm, and each arm holds
// unions of its own: without the memory, the same two nodes were compared again for every pair
// above them, and 68 kB of nested blocks took 42 seconds.

import { canonicalJson, isJsonObject } from '@ultimat3/core';
import type { ManifestChange } from './diff-change';
import type { Facet } from './diff-schema-facets';

/**
 * `input` arrives over HTTP, as JSON or as the text of a URL or a form; `payload` is JSON alone, a
 * job's; `output` is what a client reads.
 */
export type SchemaDirection = 'input' | 'payload' | 'output';
export type Changes = readonly ManifestChange[];

/** The memory of one comparison, and its size: `steps` is what a test bounds. */
export interface Work {
  steps: number;
  /** What moved between two nodes, by paths that start at them: read again wherever they stand. */
  readonly changes: Map<string, Changes>;
  /** Equal nodes share a number, however often the document repeats them. */
  readonly numbers: Map<string, number>;
  readonly numbered: WeakMap<object, number>;
}

export const newWork = (): Work => ({
  steps: 0,
  changes: new Map(),
  numbers: new Map(),
  numbered: new WeakMap(),
});

/** One comparison from one side. Its functions are how a union reaches back into its arms. */
export interface Walk {
  readonly direction: SchemaDirection;
  readonly work: Work;
  compare(path: string, before: unknown, after: unknown, omittable?: boolean): Changes;
  /** Whether every value `inner` lets through is let through by `outer`, as far as can be shown. */
  within(inner: unknown, outer: unknown): boolean;
  /** Whether going from `before` to `after` breaks nobody on this side. */
  safe(before: unknown, after: unknown): boolean;
}

/** The number a node goes by: equal ones share it. */
function numberOf(work: Work, node: unknown): number {
  const known = isJsonObject(node) ? work.numbered.get(node) : undefined;
  if (known !== undefined) return known;
  const text = canonicalJson(node ?? true);
  const number = work.numbers.get(text) ?? work.numbers.size;
  work.numbers.set(text, number);
  if (isJsonObject(node)) work.numbered.set(node, number);
  return number;
}

/** Whether two nodes say the same, read once per node however often it is asked. */
export const equal = (work: Work, left: unknown, right: unknown): boolean =>
  left === right || numberOf(work, left) === numberOf(work, right);

/** The changes between two nodes at `path`, worked out once for the pair; each line said once. */
export function changesOnce(
  work: Work,
  question: string,
  path: string,
  before: unknown,
  after: unknown,
  answer: () => Changes,
): Changes {
  const key = `${question} ${numberOf(work, before)} ${numberOf(work, after)}`;
  let known = work.changes.get(key);
  if (known === undefined) {
    work.steps += 1;
    // Several variants may hold one member that moved one way.
    const lines = new Map(answer().map((change) => [`${change.path} ${change.detail}`, change]));
    known = [...lines.values()];
    work.changes.set(key, known);
  }
  if (path === '') return known;
  return known.map((change) => ({ ...change, path: `${path}${change.path}` }));
}

/** Wider breaks a reader, narrower breaks a sender, and `other` breaks both. */
export function judged(
  path: string,
  direction: SchemaDirection,
  facets: readonly Facet[],
): Changes {
  const safe = direction === 'output' ? 'narrower' : 'wider';
  return facets.map(({ relation, detail }) => ({
    kind: relation === safe ? 'additive' : 'breaking',
    path,
    detail,
  }));
}

export const breaks = (changes: Changes): boolean =>
  changes.some((change) => change.kind === 'breaking');
