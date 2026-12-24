// Cursor pagination, and only cursor pagination. `AdminListQuery` has no `offset` field, so
// "page 400" cannot be expressed: an operator paging a table that is being written to would
// otherwise skip and repeat rows, and every page would re-scan everything before it.
// The position itself is encoded by `@ultimat3/core` — one signed cursor format, framework-wide.

import type { Page } from '@ultimat3/core';
import { decodeCursor, encodeCursor, isUltimateError, pageOf } from '@ultimat3/core';
import { moneyCursorText } from './keyset-seek';
import type { AdminFilter, AdminListQuery, AdminRow, AdminSort } from './registry';
import { rowId } from './registry';
import { type AdminResource, repoOf } from './resource';
import { maskedFieldsOf } from './row-projection';

export interface AdminCursor {
  readonly field: string;
  /** The boundary row's sort value as text, or `null` when it holds none — a position too. */
  readonly value: string | null;
  readonly id: string;
  readonly direction: 'after' | 'before';
}

/** Asking for the name alone keeps the codec free of the row generic. */
type CursorResource = Pick<AdminResource, 'name'>;

/**
 * The signed scope binds a cursor to the resource that issued it: a position taken from the
 * posts table cannot be replayed against users, whatever an operator pastes into the URL.
 */
const cursorScope = (resource: CursorResource): string => `admin:${resource.name}`;

export function encodeAdminCursor(resource: CursorResource, cursor: AdminCursor): string {
  return encodeCursor({
    scope: cursorScope(resource),
    key: [cursor.direction, cursor.field, cursor.value],
    id: cursor.id,
  });
}

/**
 * An unreadable cursor yields `null`, i.e. the first page — a stale bookmark or a hand-edited
 * URL should show the operator page one, not an error page. Deliberately softer than the repo
 * and the read primitive, which surface `X_CURSOR_INVALID`: those are called by code that must
 * learn it paged wrong, while a human just wants the table to render. Forgery is covered either
 * way — core verifies the signature before the payload is trusted, so a tampered or borrowed
 * cursor lands on page one instead of a seek position the client invented.
 */
export function decodeAdminCursor(
  resource: CursorResource,
  raw: string | null | undefined,
): AdminCursor | null {
  if (raw === null || raw === undefined || raw === '') return null;
  try {
    const payload = decodeCursor(raw, cursorScope(resource));
    if (payload.key.length !== 3) return null;
    const [direction, field, value] = payload.key;
    if (direction !== 'after' && direction !== 'before') return null;
    if (typeof field !== 'string' || (typeof value !== 'string' && value !== null)) return null;
    return { direction, field, value, id: payload.id };
  } catch (error) {
    if (isUltimateError(error) && error.code === 'X_CURSOR_INVALID') return null;
    throw error;
  }
}

export interface PageRequest {
  readonly cursor?: string | null;
  readonly limit?: number;
  readonly sort?: AdminSort;
  readonly where?: readonly AdminFilter[];
}

/**
 * `@ultimat3/core`'s `Page` — `hasMore` (a page exists AFTER this one, what the Next control is
 * enabled by, in both directions) and `nextCursor` (`null` exactly when it is false) — plus what
 * only a screen pages by: the sort, the size, and the cursor that walks BACK.
 */
export type AdminPage<Row extends AdminRow> = Page<Row> & {
  readonly sort: AdminSort;
  readonly pageSize: number;
  readonly prevCursor: string | null;
};

/**
 * The cursor this request may seek by: `null` (page one) when it was issued under another sort
 * field. Its boundary value is that column's, so seeking the requested column by it lands at an
 * arbitrary position — an empty page with a Previous link. `listQuery` and `pageFrom` both read
 * it, so the query and the page agree on whether there is a past.
 */
function cursorFor(
  resource: CursorResource,
  req: PageRequest,
  sort: AdminSort,
): AdminCursor | null {
  const cursor = decodeAdminCursor(resource, req.cursor);
  return cursor === null || cursor.field !== sort.field ? null : cursor;
}

/** The repo query for one page. Asks for `limit + 1` to learn whether a next page exists. */
export function listQuery<Row extends AdminRow>(
  resource: AdminResource<Row>,
  req: PageRequest = {},
): AdminListQuery {
  const sort = req.sort ?? resource.defaultSort;
  const limit = Math.max(1, Math.min(req.limit ?? resource.pageSize, 200));
  const cursor = cursorFor(resource, req, sort);
  const bound =
    cursor === null ? undefined : { field: cursor.field, value: cursor.value, id: cursor.id };

  return {
    sort,
    limit: limit + 1,
    ...(req.where === undefined ? {} : { where: req.where }),
    ...(bound === undefined
      ? {}
      : cursor?.direction === 'before'
        ? { before: bound }
        : { after: bound }),
  };
}

/**
 * The boundary's sort value as the cursor carries it. A NULL stays `null` — JSON holds one — and
 * is never `''`: an empty string is a text value of its own, and the seek past a NULL boundary
 * reads the NULL rows, which a seek past `''` never reaches. A money value is `<currency>:<minor>`.
 */
const cursorValue = (row: AdminRow, field: string): string | null => {
  const value = row[field];
  if (value instanceof Date) return value.toISOString();
  // A money sort is (currency, minor): the cursor carries both, or the next page cannot resume.
  return value === null || value === undefined ? null : (moneyCursorText(value) ?? String(value));
};

/**
 * Turn `limit + 1` rows into a page plus the cursors that walk off either end.
 *
 * The extra row is on the side the keyset walked TOWARD, so the direction decides everything:
 *  - `after` (and the first page, which has no cursor): the overflow row is the tail, and it means
 *    a next page exists. A previous page exists iff a cursor got us here.
 *  - `before`: the overflow row is the HEAD — the repo returns the page in the query's sort order,
 *    so the row furthest back is index 0 — and it means a *previous* page exists. A next page
 *    always exists, because paging backwards is only reachable from a later page.
 *
 * Reading `hasMore` as "the fetch overflowed" regardless of direction disabled Next on every
 * backward page (the operator could not walk back to where they came from) and left Previous
 * enabled past the first row; trimming the tail on a backward page silently skipped the row next
 * to the cursor. One flag, both bugs.
 */
export function pageFrom<Row extends AdminRow>(
  resource: AdminResource<Row>,
  req: PageRequest,
  fetched: readonly Row[],
): AdminPage<Row> {
  const sort = req.sort ?? resource.defaultSort;
  const pageSize = Math.max(1, Math.min(req.limit ?? resource.pageSize, 200));
  const incoming = cursorFor(resource, req, sort);
  const backwards = incoming?.direction === 'before';
  const overflow = fetched.length > pageSize;

  const rows = !overflow
    ? fetched
    : backwards
      ? fetched.slice(fetched.length - pageSize)
      : fetched.slice(0, pageSize);
  const last = rows[rows.length - 1];
  const first = rows[0];

  // Signed is not sealed: a cursor is text anyone may read, in a URL and in a tool's answer. Under a
  // sort by a column the admin does not show it names the row alone, and `fetchPage` reads the rest.
  const masked = maskedFieldsOf(resource).has(sort.field);
  const value = (row: Row): string | null => (masked ? null : cursorValue(row, sort.field));
  const hasMore = backwards ? true : overflow;
  const hasPrevious = backwards ? overflow : incoming !== null;

  // `pageOf` derives `hasMore` from the cursor, so Next is enabled exactly when it leads somewhere.
  const next = pageOf(
    rows,
    hasMore && last !== undefined
      ? encodeAdminCursor(resource, {
          direction: 'after',
          field: sort.field,
          value: value(last),
          id: rowId(last, resource.idField),
        })
      : null,
  );
  return {
    ...next,
    sort,
    pageSize,
    prevCursor:
      hasPrevious && first !== undefined
        ? encodeAdminCursor(resource, {
            direction: 'before',
            field: sort.field,
            value: value(first),
            id: rowId(first, resource.idField),
          })
        : null,
  };
}

export async function fetchPage<Row extends AdminRow>(
  resource: AdminResource<Row>,
  req: PageRequest = {},
): Promise<AdminPage<Row>> {
  const asked = await positioned(resource, req);
  const fetched = await repoOf(resource).list(asked.query);
  return pageFrom(resource, asked.req, fetched);
}

/**
 * The query, its position completed for a cursor that names only its row (`pageFrom`): the boundary
 * is that row's value as it is now. A row that is gone has no position, so the answer is page one.
 */
async function positioned<Row extends AdminRow>(
  resource: AdminResource<Row>,
  req: PageRequest,
): Promise<{ readonly query: AdminListQuery; readonly req: PageRequest }> {
  const query = listQuery(resource, req);
  const bound = query.after ?? query.before;
  if (bound === undefined || !maskedFieldsOf(resource).has(bound.field)) return { query, req };
  const row = await repoOf(resource).find(bound.id);
  if (row === null) {
    const { cursor: _gone, ...first } = req;
    return { query: listQuery(resource, first), req: first };
  }
  const { after, before: _before, ...rest } = query;
  const at = { ...bound, value: cursorValue(row, bound.field) };
  return { query: { ...rest, ...(after === undefined ? { before: at } : { after: at }) }, req };
}
