// Single responsibility: the issues a read's input earns for carrying keys its schema never
// declared (#1281) — one per key, addressed by its path, naming the nearest declared key. Refused
// as `X_INPUT_INVALID` by `validate.ts`, so the published `additionalProperties: false` is true.
// `@ultimat3/action`'s `validate-unknown-keys.ts` is the write twin (query cannot import action).

import { nearestName, renderCauseValue } from '@ultimat3/core';
import type { StandardSchemaV1, ValidationIssue } from '@ultimat3/schema';
import { MAX_ISSUES, tryIntrospect, unknownKeys } from '@ultimat3/schema';

/**
 * The first undeclared key with a near declared name: what the fix line tells the caller to rename
 * — or, when the same object already carries that name (`taken`), to remove.
 */
export interface UnknownKeyRename {
  readonly path: string;
  readonly nearest: string;
  readonly taken: boolean;
}

export interface UnknownKeyRefusal {
  readonly issues: readonly ValidationIssue[];
  /** `true` when the walk stopped at `MAX_ISSUES`, so `issues` may be a prefix. */
  readonly truncated: boolean;
  readonly rename?: UnknownKeyRename;
}

/** A path is the caller's text: bounded before it reaches a cause, an issue or a fix line. */
const MAX_PATH = 128;
const bounded = (path: string): string =>
  path.length <= MAX_PATH ? path : `${path.slice(0, MAX_PATH)}…`;

const NONE: UnknownKeyRefusal = { issues: [], truncated: false };

/** No room left: the walk is skipped, and the list it would have extended is said to be a prefix. */
const SPENT: UnknownKeyRefusal = { issues: [], truncated: true };

/**
 * Empty for a clean input and for a schema the active provider cannot describe — a foreign
 * library's own strictness decides there. Pure: the input is read, never changed. `budget` is the
 * room the parse's own issues left under `MAX_ISSUES`: none, and the walk is never run; some, and
 * only that many keys are named — so a rename is offered only for a key the list carries.
 */
export function unknownKeyRefusal(
  schema: StandardSchemaV1,
  raw: unknown,
  budget: number = MAX_ISSUES,
): UnknownKeyRefusal {
  if (budget <= 0) return SPENT;
  const node = tryIntrospect(schema);
  if (node === undefined) return NONE;
  // One past the room, so a walk that had more to name says so; never past MAX_ISSUES.
  const all = unknownKeys(node, raw, budget + 1);
  if (all.length === 0) return NONE;
  const found = all.slice(0, budget);
  let rename: UnknownKeyRename | undefined;
  const issues = found.map(({ path, key, declared, present }): ValidationIssue => {
    // A key past `MAX_PATH` is no typo of a declared name, and `nearestName`'s cost grows with it.
    const nearest = key.length > MAX_PATH ? undefined : nearestName(key, declared);
    const at = bounded(path);
    const taken = nearest !== undefined && present.includes(nearest);
    if (nearest !== undefined && rename === undefined) rename = { path: at, nearest, taken };
    const message =
      nearest === undefined
        ? 'is not declared by the input schema'
        : taken
          ? `is not declared by the input schema, and ${renderCauseValue(nearest)} is already sent — remove this key`
          : `is not declared by the input schema — did you mean ${renderCauseValue(nearest)}?`;
    return { path: at, expected: 'a declared key', received: 'an undeclared key', message };
  });
  const truncated = all.length > budget || all.length >= MAX_ISSUES;
  return rename === undefined ? { issues, truncated } : { issues, truncated, rename };
}
