// The connection `x doctor` asks a database on: one session for each probe, whose questions follow one
// another. A pool fills to its `max` on first use, so each probe opened the 20 of the web role, beside
// an app that runs, on a server that may allow 60 in all.

import type { Role } from '@ultimat3/core';
import { type PostgresClient, postgresClient } from '@ultimat3/db';

/** Throws what `postgresClient` does for a pooler mode or a role that it refuses. */
export const doctorClient = (
  url: string,
  env: Readonly<Record<string, string | undefined>>,
  role?: Role,
): PostgresClient =>
  postgresClient({
    url,
    env,
    applicationName: 'x-doctor',
    profile: { max: 1 },
    ...(role === undefined ? {} : { role }),
  });
