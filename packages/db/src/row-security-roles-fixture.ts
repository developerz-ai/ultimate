// The two roles on the test server, for live suites. Other checkouts of a machine prepare the same
// server meanwhile, so they are made under the lock every one of them takes.

import type { DbClient, PostgresClient } from './client';
import { ensureRowSecurityRoles, ROW_SECURITY_ROLES_LOCK } from './row-security-roles';
import { raw } from './sql';

/** `server` is one session in the admin database, `owner` one in the database that gets the grants. */
export async function ensureRolesOnServer(server: PostgresClient, owner: DbClient): Promise<void> {
  const key = `hashtext('${ROW_SECURITY_ROLES_LOCK}')`;
  await server.execute(raw(`select pg_advisory_lock(${key})`));
  try {
    await ensureRowSecurityRoles(owner);
  } finally {
    await server.execute(raw(`select pg_advisory_unlock(${key})`));
  }
}
