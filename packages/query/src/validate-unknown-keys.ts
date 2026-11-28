// Single responsibility: the issues a read's input earns for carrying keys its schema never
// declared (#1281) — one per key, addressed by its path, naming the nearest declared key. Refused
// as `X_INPUT_INVALID` by `validate.ts`, so the published `additionalProperties: false` is true.
// `@ultimat3/action`'s `validate-unknown-keys.ts` is the write twin (query cannot import action).

import { nearestName, renderCauseValue } from '@ultimat3/core';
import type { StandardSchemaV1, ValidationIssue } from '@ultimat3/schema';
import { MAX_ISSUES, tryIntrospect, unknownKeys } from '@ultimat3/schema';

/** The first undeclared key with a near declared name: what the fix line tells the caller to rename. */
export interface UnknownKeyRename {
  readonly path: string;
  readonly nearest: string;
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

/**
 * Empty for a clean input and for a schema the active provider cannot describe — a foreign
 * library's own strictness decides there. Pure: the input is read, never changed.
 */
export function unknownKeyRefusal(schema: StandardSchemaV1, raw: unknown): UnknownKeyRefusal {
  const node = tryIntrospect(schema);
  if (node === undefined) return NONE;
  const found = unknownKeys(node, raw);
  if (found.length === 0) return NONE;
  let rename: UnknownKeyRename | undefined;
  const issues = found.map(({ path, key, declared }): ValidationIssue => {
    // A key past `MAX_PATH` is no typo of a declared name, and `nearestName`'s cost grows with it.
    const nearest = key.length > MAX_PATH ? undefined : nearestName(key, declared);
    const at = bounded(path);
    if (nearest !== undefined && rename === undefined) rename = { path: at, nearest };
    const message =
      nearest === undefined
        ? 'is not declared by the input schema'
        : `is not declared by the input schema — did you mean ${renderCauseValue(nearest)}?`;
    return { path: at, expected: 'a declared key', received: 'an undeclared key', message };
  });
  const truncated = found.length >= MAX_ISSUES;
  return rename === undefined ? { issues, truncated } : { issues, truncated, rename };
}
