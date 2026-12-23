/**
 * The two route keys whose ABSENCE is the permissive answer: no `policy` is a public page, no
 * `cache` an ungated `ssr` page a CDN may keep. So a key that is present and holds no answer is
 * refused — `{ ...groupDefaults, ...route }` with `policy: undefined` in `route` erased the group's
 * guard, and reading the erased key as "undeclared" served a gated page to everyone.
 */

import { renderCauseValue } from '@ultimat3/core';
import { RouteModeInvalidError } from './errors';

/** What a caller that bypassed the types — a cast, plain JS, a merge — may really have handed over. */
interface DeclaredAccess {
  readonly policy?: unknown;
  readonly cache?: unknown;
}

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null;

/** Called by `defineRoute` on the raw declaration, before an absent key and an erased one look alike. */
export function assertRouteAccess(def: DeclaredAccess): void {
  if (Object.hasOwn(def, 'policy')) assertGuard(def.policy);
  if (Object.hasOwn(def, 'cache') && (def.cache === undefined || def.cache === null)) {
    throw new RouteModeInvalidError(
      `cache: ${renderCauseValue(def.cache)} erases the route's cache — a default merged under it is lost, and an ungated 'ssr' page with none is offered to a shared cache`,
      "cache: 'no-store'   // state the cache — or delete the key to keep the merged default",
    );
  }
}

/** A guard names a permission. Nothing else is one, and none of it may read as "public". */
function assertGuard(policy: unknown): void {
  if (isObject(policy) && namesPermission(policy)) return;
  throw new RouteModeInvalidError(
    `policy: ${renderCauseValue(policy)} is not a guard, and a route must not lose or loosen one in silence — with none the page is public, with one naming no permission every signed-in visitor passes`,
    "policy: { permission: 'org:read' }   // the permission this page requires — or delete the key: a merged default is kept, and a page with none is public",
  );
}

const namesPermission = (policy: Readonly<Record<string, unknown>>): boolean =>
  typeof policy['permission'] === 'string' && policy['permission'] !== '';
