// Single responsibility: API keys after their issue. An org's as its admin reads them — newest first,
// a page at a time, revoked and expired ones marked rather than missing, and never a hash — and the
// ended ones leaving the store, a batch at a time, when the app says: how long a marked key is worth
// keeping is the app's answer, so nothing here runs by itself.

import {
  CursorInvalidError,
  decodeCursor,
  encodeCursor,
  NotImplementedError,
  type Page,
  pageOf,
  renderCauseValue,
} from '@ultimat3/core';
import type { ApiKeyListing, ApiKeyPage, AuthApiKeyRecord } from './adapter';
import { type ApiKeySummary, describeApiKey } from './api-keys';
import type { Auth } from './auth';
import { assertFiniteAuthCount } from './policy-numbers';

export const DEFAULT_API_KEY_PAGE = 50;
/** The most one page holds, whatever `limit` asked: `hasMore` says there is another. */
export const MAX_API_KEY_PAGE = 200;

/** Of the key itself. `verifyApiKey` also refuses one whose owner is disabled or gone. */
export type ApiKeyStatus = 'active' | 'revoked' | 'expired';

export interface OrgApiKey extends ApiKeySummary {
  /** `null` for a key nobody named. */
  readonly name: string | null;
  /** The user the key was issued to; `null` for the org's own. */
  readonly userId: string | null;
  readonly status: ApiKeyStatus;
}

export interface ListOrgApiKeysOptions {
  /** The previous page's `nextCursor`; absent or `null` for the first page. */
  readonly after?: string | null | undefined;
  /** Default `DEFAULT_API_KEY_PAGE`, never more than `MAX_API_KEY_PAGE`. */
  readonly limit?: number | undefined;
}

/** An adapter written before `listApiKeysByOrg`: the member is optional, so it is asked per call. */
const listingUnsupported = (adapter: string): NotImplementedError =>
  new NotImplementedError({
    cause: `the auth adapter ${renderCauseValue(adapter)} has no listApiKeysByOrg method, so an org's api keys cannot be listed`,
    fix: 'defineAuth({ adapter: postgresAuthAdapter() })   // or memoryAuthAdapter(); an adapter of your own implements listApiKeysByOrg(orgId, { after, limit }), held by authAdapterConformance',
    meta: { adapter },
  });

/** Revoked first: a key that was both is one somebody ended. Expired from the instant it names. */
const statusOf = (key: ApiKeyListing, nowMs: number): ApiKeyStatus => {
  if (key.revokedAt !== null) return 'revoked';
  return key.expiresAt !== null && nowMs >= key.expiresAt.getTime() ? 'expired' : 'active';
};

/**
 * One page of the keys issued to `orgId`, newest first. Whether the caller may read that org's keys
 * is the app's policy: this takes the id it is given, as `listOrgUsers` does.
 */
export async function listOrgApiKeys(
  auth: Auth,
  orgId: string,
  options: ListOrgApiKeysOptions = {},
): Promise<Page<OrgApiKey>> {
  const list = auth.adapter.listApiKeysByOrg;
  if (list === undefined) throw listingUnsupported(auth.adapter.name);
  const asked = assertFiniteAuthCount(
    'listOrgApiKeys.limit',
    options.limit ?? DEFAULT_API_KEY_PAGE,
    'a page of that size is no page',
    1,
  );
  const page = await list.call(auth.adapter, orgId, {
    after: options.after ?? null,
    limit: Math.min(asked, MAX_API_KEY_PAGE),
  });
  const nowMs = auth.clock.now().getTime();
  // Field by field, never a spread: an adapter that answered whole records still leaks no hash.
  const rows = page.rows.map((key) => ({
    ...describeApiKey(key),
    name: key.name ?? null,
    userId: key.userId,
    status: statusOf(key, nowMs),
  }));
  return pageOf(rows, page.nextCursor);
}

/** What a cursor of one org's keys is signed for. One copy: both adapters page with it. */
export const apiKeyCursorScope = (orgId: string): string => `x_api_keys:${orgId}`;

/**
 * Newest first, then by id descending: `order by created_at desc, id collate "C" desc`. An issued id
 * is hex, where `<` is that byte order.
 */
const newestFirst = (a: AuthApiKeyRecord, b: AuthApiKeyRecord): number =>
  b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/** The memory adapter's page: the Postgres adapter's `keyset` over an array. */
export function pageOrgApiKeys(
  records: Iterable<AuthApiKeyRecord>,
  orgId: string,
  page: ApiKeyPage,
): Page<ApiKeyListing> {
  let seek: ((key: AuthApiKeyRecord) => boolean) | undefined;
  if (page.after !== null) {
    const { key, id } = decodeCursor(page.after, apiKeyCursorScope(orgId));
    const [at] = key;
    if (typeof at !== 'number') throw new CursorInvalidError('it carries no position to seek');
    // A position, not a row: the page goes on when the key it ended on is gone.
    seek = ({ createdAt, id: other }) =>
      createdAt.getTime() < at || (createdAt.getTime() === at && other < id);
  }
  const rows = [...records]
    .filter((key) => key.orgId === orgId && (seek === undefined || seek(key)))
    .sort(newestFirst);
  const shown = rows.slice(0, page.limit).map(({ keyHash: _hash, ...key }) => key);
  const last = shown.at(-1);
  return pageOf(
    shown,
    last === undefined || rows.length <= shown.length
      ? null
      : encodeCursor({
          scope: apiKeyCursorScope(orgId),
          key: [last.createdAt.getTime()],
          id: last.id,
        }),
  );
}

export const DEFAULT_ENDED_API_KEY_BATCH = 1_000;
/** The most one call deletes, whatever `limit` asked. */
export const MAX_ENDED_API_KEY_BATCH = 10_000;

export interface DeleteEndedApiKeysOptions {
  /** Keys that were revoked or expired before this instant go. Never one that still works. */
  readonly before: Date;
  /** Default `DEFAULT_ENDED_API_KEY_BATCH`, never more than `MAX_ENDED_API_KEY_BATCH`. */
  readonly limit?: number | undefined;
}

/** An adapter written before `deleteEndedApiKeys`: the member is optional, so it is asked per call. */
const purgeUnsupported = (adapter: string): NotImplementedError =>
  new NotImplementedError({
    cause: `the auth adapter ${renderCauseValue(adapter)} has no deleteEndedApiKeys method, so its ended api keys cannot be deleted`,
    fix: 'defineAuth({ adapter: postgresAuthAdapter() })   // or memoryAuthAdapter(); an adapter of your own implements deleteEndedApiKeys(before, limit), held by authAdapterConformance',
    meta: { adapter },
  });

/**
 * One batch: answers how many keys went, and `limit` of them means there may be more. A deleted key
 * is refused in the words a revoked one is, `X_API_KEY_INVALID`.
 */
export async function deleteEndedApiKeys(
  auth: Auth,
  options: DeleteEndedApiKeysOptions,
): Promise<number> {
  const remove = auth.adapter.deleteEndedApiKeys;
  if (remove === undefined) throw purgeUnsupported(auth.adapter.name);
  const before = assertFiniteAuthCount(
    'deleteEndedApiKeys.before',
    options.before.getTime(),
    'no key ended before an instant that is none',
    0,
  );
  const limit = assertFiniteAuthCount(
    'deleteEndedApiKeys.limit',
    options.limit ?? DEFAULT_ENDED_API_KEY_BATCH,
    'a batch of that size deletes nothing',
    1,
  );
  // An `expires_at` still ahead is a key in use: "before" an instant to come is before now.
  const ended = new Date(Math.min(before, auth.clock.now().getTime()));
  return remove.call(auth.adapter, ended, Math.min(limit, MAX_ENDED_API_KEY_BATCH));
}

/** The in-memory twin of the Postgres adapter's `where`: the ids one batch takes. */
export function endedApiKeyIds(
  keys: Iterable<AuthApiKeyRecord>,
  before: Date,
  limit: number,
): readonly string[] {
  const ids: string[] = [];
  for (const key of keys) {
    if (ids.length >= limit) break;
    if ([key.revokedAt, key.expiresAt].some((at) => at !== null && at < before)) ids.push(key.id);
  }
  return ids;
}
