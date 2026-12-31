// What `x db seed` says before it writes to a database on another machine from a shell that names no
// environment. Such a shell reads as development, so `DATABASE_URL=<prod> x db seed` put dev fixtures
// in production and reported them as inserted. Said and not refused: a team whose development
// database is remote seeds it exactly so.

import { logger } from '@ultimat3/core';
import { databaseHost, type RollbackDatabase, remoteDatabase } from './db-rollback-consent';
import { namesNoEnvironment } from './framework-env';

type Env = Readonly<Record<string, string | undefined>>;

/** The database's host where the run has to be warned about, `undefined` where it is as asked. */
export function unnamedRemoteSeed(env: Env, database: RollbackDatabase): string | undefined {
  if (database.mode !== 'external' || !remoteDatabase(database.url)) return undefined;
  if (!namesNoEnvironment(env)) return undefined;
  // The host alone: the rest of the URL is a credential, and so may be what stands as `?host=`.
  const host = databaseHost(database.url) ?? '';
  return /^(?:[\w.-]+|\[[\da-f:.]+\])$/i.test(host) ? host : 'a URL that names no host';
}

/** On stderr under `--json` too, and before the first row: a reader can still stop it. */
export function warnUnnamedRemoteSeed(env: Env, database: RollbackDatabase): void {
  const host = unnamedRemoteSeed(env, database);
  if (host === undefined) return;
  logger.warn('x db seed writes development rows to a database on another machine', {
    host,
    cause:
      'DATABASE_URL names another machine and neither ULTIMATE_ENV nor NODE_ENV says which environment it is, so this run reads as development',
    fix: 'export ULTIMATE_ENV=production   # or staging, or development: the one that database is; x db seed then writes only the tiers that environment takes, and x db seed --dry-run writes nothing',
  });
}
