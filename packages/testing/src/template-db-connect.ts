// The admin session of a template database. ONE connection, never a pool: an advisory lock belongs
// to the session that took it, and a pool may hand the next statement to another.

import { urlForDatabase } from '@ultimat3/db/url-target';
import type { SqlRunner } from './template-db';

/** Name the database of a Postgres URL, keeping its credentials and its other parameters. */
export function urlFor(adminUrl: string, database: string): string {
  return urlForDatabase(adminUrl, database);
}

export function connectSql(url: string, connectionTimeout?: number): Required<SqlRunner> {
  // Bun.SQL is the blessed Postgres client; no driver package, no pool config to get wrong.
  const sql = new Bun.SQL(url, {
    max: 1,
    ...(connectionTimeout === undefined ? {} : { connectionTimeout }),
  });
  return {
    exec: async (statement) => {
      await sql.unsafe(statement);
    },
    query: async (statement) => [...(await sql.unsafe(statement))],
    close: () => sql.close(),
  };
}
