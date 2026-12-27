// `@ultimat3/db/url-target`: another database, or another role, in a Postgres URL. A query parameter
// wins over the URL's own part in `Bun.SQL`, so setting the part alone changes nothing for a URL
// that carries one (#1961). Its own entry: the tests and `x db gen` ask, and no role of an app does.

import { DbError } from './errors';

const TARGET = ['hostname', 'port', 'path', 'database', 'username', 'password'] as const;
type Target = Partial<Record<(typeof TARGET)[number], string | number>>;

/**
 * What the driver makes of a URL, with its defaults and `PGHOST`; `path` is a socket's, in place of
 * the host. `Bun.SQL` connects at its first query, so asking it opens nothing.
 */
const targetOf = (url: string): Target => new Bun.SQL(url).options as Target;

/** `url` without the parameters that override what is about to be set, in any case. */
function without(url: string, ...names: readonly string[]): URL {
  const next = new URL(url);
  for (const key of [...next.searchParams.keys()]) {
    if (names.includes(key.toLowerCase())) next.searchParams.delete(key);
  }
  return next;
}

/**
 * `next`, once the driver takes `part` from it and all else as from `url`. A setter of `URL` that
 * cannot do its work does nothing and says nothing: the caller would go on as the old role.
 */
function taken(next: URL, url: string, part: Target, asked: string): string {
  const wanted: Target = { ...targetOf(url), ...part };
  const now = targetOf(next.toString());
  if (TARGET.every((name) => now[name] === wanted[name])) return next.toString();
  throw new DbError({
    code: 'X_DB_UNAVAILABLE',
    cause: `${asked} cannot be written into this Postgres url: the driver would take another server, database or role from it`,
    fix: 'DATABASE_URL=postgres://user@host:5432/database   # in the variable that holds it, with the host and the database in the url itself; a socket is ?host=/its/directory',
  });
}

/** `url` with `database` in place of its own; the server, the role and every other parameter stay. */
export function urlForDatabase(url: string, database: string): string {
  const next = without(url, 'dbname', 'database');
  next.pathname = `/${encodeURIComponent(database)}`;
  return taken(next, url, { database }, `the database "${database}"`);
}

/** `url` signing in as `user`; the server, the database and every other parameter stay. */
export function urlForUser(url: string, user: string, password: string): string {
  const next = without(url, 'user', 'password');
  // `URL` takes credentials only beside a host: the one the driver takes, which `PGHOST` may name.
  if (next.hostname === '') next.hostname = String(targetOf(url).hostname);
  next.username = encodeURIComponent(user);
  next.password = encodeURIComponent(password);
  return taken(next, url, { username: user, password }, `the role "${user}"`);
}
