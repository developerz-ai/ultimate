// The partition function against the serving role, on the embedded PGlite and its own two roles:
// it makes the next partition and retires an expired one, and is a way to nothing else.

import { afterAll, beforeAll, describe, test } from 'bun:test';
import { PARTITION_PROOFS, type PartitionSeat, prepareSeat } from './partition-security-fixture';
import { pgliteClient } from './pglite';
import { APP_ROLE, assumeRole, ensureRowSecurityRoles, MIGRATOR_ROLE } from './row-security-roles';
import { raw } from './sql';

const PGLITE_BOOT_MS = 60_000;

describe('embedded · pglite · the partition function and the serving role', () => {
  const client = pgliteClient();
  const as = async (role: typeof APP_ROLE | typeof MIGRATOR_ROLE) => {
    await assumeRole(client, role);
    return client;
  };
  const seat: PartitionSeat = {
    server: async () => {
      await client.execute(raw('reset role'));
      return client;
    },
    migrator: () => as(MIGRATOR_ROLE),
    app: () => as(APP_ROLE),
  };

  beforeAll(async () => {
    await ensureRowSecurityRoles(client);
    await prepareSeat(seat);
  }, PGLITE_BOOT_MS);
  afterAll(() => client.close());

  for (const [name, prove] of Object.entries(PARTITION_PROOFS)) {
    test(name, () => prove(seat), PGLITE_BOOT_MS);
  }
});
