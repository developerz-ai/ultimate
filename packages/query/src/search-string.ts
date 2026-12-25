// The read's input as a search string — the ONE encoding the typed client sends and a download's
// minted URL carries, so the route's `coerceQuery` reads both back the same way. A leaf: the
// browser client imports it, and it imports nothing that registers a code table.

import { isJsonObject } from '@ultimat3/core/page';
import { QueryInputNullItemError } from './input-null-error';
import type { PageControls } from './page-controls';
import { PAGE_AFTER_KEY, PAGE_FIRST_KEY } from './page-keys';

/** `?_empty=teams`: the caller sent `teams` as `[]`. One entry per member. */
export const EMPTY_NAMES = '_empty';
/** `?_null=assignee`: the caller sent `assignee` as `null`. One entry per member. */
export const NULL_NAMES = '_null';

/**
 * Input as a query string. Keys are sorted so the same input always produces the
 * same URL — a GET is a cache key, and an unstable one caches nothing.
 *
 * The page controls come LAST, after the sorted input and in a fixed order, so a paged URL is the
 * plain URL with a suffix — the same dedup key for the same page, and a log line a reader can
 * split at `_first=` to recover the read underneath.
 *
 * An empty array and a `null` have no characters of their own, so each is NAMED under a reserved
 * key, and `searchInputOf` (`input-shape.ts`) puts it back. Sending nothing read as "no filter":
 * `{ teams: [] }`, a member of no team, was answered every team's rows. A server from before the
 * two keys refuses them as undeclared input (`X_INPUT_INVALID`), so it never answers the wider read.
 *
 * A `null` or `undefined` INSIDE a list has no name to go under: it arrived as that word and matched
 * other rows than the same call in process. Refused here, when one is sent, so a declaration that admits
 * one still serves every call without it.
 */
export function searchOf(input: unknown, page?: PageControls): string {
  const params = new URLSearchParams();
  if (isJsonObject(input)) {
    for (const key of Object.keys(input).sort()) {
      const value = input[key];
      if (value === undefined) continue;
      const items = value === null ? [] : Array.isArray(value) ? value : [value];
      if (items.length === 0) params.append(value === null ? NULL_NAMES : EMPTY_NAMES, key);
      for (const item of items as readonly unknown[]) {
        if (item === null || item === undefined) throw new QueryInputNullItemError(key);
        params.append(key, wireText(item));
      }
    }
  }
  if (page !== undefined) {
    params.append(PAGE_FIRST_KEY, String(page.first));
    if (page.after !== undefined) params.append(PAGE_AFTER_KEY, page.after);
  }
  return params.toString();
}

/**
 * One value as the characters `coerceQuery` reads back. A `Date` is its ISO instant: through
 * `JSON.stringify` it arrived wrapped in quotes, which `t.date` refuses on the far side. An
 * Invalid Date has no instant, and `toISOString()` throws a bare `RangeError` on it, so it is sent
 * as the text it prints and the read's own schema says what is wrong with it.
 */
function wireText(item: unknown): string {
  if (item instanceof Date) return Number.isNaN(item.getTime()) ? String(item) : item.toISOString();
  return typeof item === 'object' ? JSON.stringify(item) : String(item);
}
