// Single responsibility: what every `findUsersByIds` answer agrees on, above the storage — the
// bound on one read, the de-duplication, the order the answer comes back in, and the one call a
// caller makes (`findUsersByIds(adapter, ids)`), which reads one id at a time only on an adapter
// written before the member existed.

import { mapBounded } from '@ultimat3/core';
import type { AuthUser, UserStore } from './adapter';
import { AuthError } from './errors';

/**
 * Most ids one `findUsersByIds` call accepts, duplicates counted. A screen of people is a page,
 * never a table: past this the caller is reading everyone, which is `listUsersByOrg`'s job.
 */
export const MAX_USERS_BY_IDS = 1000;

/** How many `findUserById` reads run at once on an adapter without `findUsersByIds`. */
const FALLBACK_READ_WIDTH = 8;

const usersByIdsTooMany = (count: number): AuthError =>
  new AuthError({
    code: 'X_AUTH_USER_IDS_TOO_MANY',
    cause: `findUsersByIds was handed ${count} ids, past MAX_USERS_BY_IDS (${MAX_USERS_BY_IDS}), duplicates counted`,
    fix: 'findUsersByIds(auth.adapter, ids.slice(at, at + MAX_USERS_BY_IDS))   // one call per slice of at most MAX_USERS_BY_IDS ids, or read only the page of ids the screen shows',
    meta: { count, max: MAX_USERS_BY_IDS },
  });

/**
 * The distinct ids, in order of first appearance — refused past `MAX_USERS_BY_IDS` before any
 * read, so an over-long list costs no statement. Empty in, empty out: the adapter skips its read.
 */
export const distinctUserIds = (ids: readonly string[]): readonly string[] => {
  if (ids.length > MAX_USERS_BY_IDS) throw usersByIdsTooMany(ids.length);
  return [...new Set(ids)];
};

/**
 * The rows found, in the order their ids first appear in `ids`; an id nobody holds is absent, with
 * no placeholder. Every adapter answers in this one order. A miss shifts every later row, so a
 * caller pairs a row with its id by `user.id`, never by position in the answer.
 */
export const inIdOrder = (
  ids: readonly string[],
  users: readonly AuthUser[],
): readonly AuthUser[] => {
  const byId = new Map(users.map((user) => [user.id, user]));
  return ids.flatMap((id) => byId.get(id) ?? []);
};

/**
 * Many users by id: the adapter's own `findUsersByIds` (one statement on `postgresAuthAdapter`),
 * else one `findUserById` per distinct id, at most `FALLBACK_READ_WIDTH` at once — the same
 * answer, the same bound, the same order either way.
 */
export const findUsersByIds = async (
  adapter: Pick<UserStore, 'findUserById' | 'findUsersByIds'>,
  ids: readonly string[],
): Promise<readonly AuthUser[]> => {
  if (adapter.findUsersByIds !== undefined) return adapter.findUsersByIds(ids);
  const found = await mapBounded(distinctUserIds(ids), (id) => adapter.findUserById(id), {
    width: FALLBACK_READ_WIDTH,
  });
  // Two distinct strings can name one row (`findUserById` on Postgres reads `ADA…` as `ada…`):
  // the first match answers, as the adapters' own batch answers each row once.
  const byId = new Map<string, AuthUser>();
  for (const user of found) if (user !== null && !byId.has(user.id)) byId.set(user.id, user);
  return [...byId.values()];
};
