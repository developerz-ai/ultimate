// The admin session of a template database. ONE connection, never a pool: an advisory lock belongs
// to the session that took it, and a pool may hand the next statement to another.

import type { SqlRunner } from './template-db';

/** Swap the database segment of a Postgres URL, keeping credentials and query parameters. */
export function urlFor(adminUrl: string, database: string): string {
  const url = new URL(adminUrl);
  url.pathname = `/${database}`;
  return url.toString();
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
