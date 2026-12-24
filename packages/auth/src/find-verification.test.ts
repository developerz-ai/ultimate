// `findVerification` answers the row `takeVerification` would take, on both shipped adapters, and
// takes nothing. The Postgres one runs its own statements on an embedded server (PGlite).

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import {
  type DbClient,
  type PgliteClient,
  pgliteClient,
  raw,
  replicatedClient,
  withReplicaReads,
} from '@ultimat3/db';
import type { AuthVerification } from './adapter';
import { postgresAuthAdapter } from './builtin-adapter';
import { memoryAuthAdapter } from './memory-adapter';
import { AUTH_TABLES } from './tables';

const START = new Date('2026-12-01T00:00:00.000Z');
const clock = frozenClock(START);
const client: PgliteClient = pgliteClient();

const row = (tokenHash: string, minute: number): AuthVerification => ({
  id: `id-${tokenHash}`,
  purpose: 'password-reset',
  identifier: 'ada@corp.test',
  tokenHash,
  expiresAt: new Date(START.getTime() + 3_600_000),
  consumedAt: null,
  createdAt: new Date(START.getTime() + minute * 60_000),
});

beforeAll(async () => {
  for (const statement of AUTH_TABLES.flatMap((table) => table.split(';'))) {
    if (statement.trim() !== '') await client.execute(raw(statement));
  }
});
afterAll(async () => {
  await client.close();
});

for (const [name, adapterOf] of [
  ['memoryAuthAdapter', () => memoryAuthAdapter(clock)],
  ['postgresAuthAdapter', () => postgresAuthAdapter(client, clock)],
] as const) {
  describe(`${name}: findVerification`, () => {
    test('finds the live row by its hash as often as asked, and never spends it', async () => {
      const adapter = adapterOf();
      const find = (hash: string, identifier = 'ada@corp.test', purpose = 'password-reset') =>
        adapter.findVerification(purpose, identifier, hash);
      await adapter.putVerification(row('first', 0));
      expect(await find('wrong')).toBeNull();
      expect(await find('first', 'bob@corp.test')).toBeNull();
      expect(await find('first', 'ada@corp.test', 'email-verify')).toBeNull();
      expect(await find('first')).toEqual(row('first', 0));
      expect(await find('first')).toEqual(row('first', 0));

      await adapter.putVerification(row('second', 1));
      expect(await find('first')).toBeNull();
      const taken = await adapter.takeVerification('password-reset', 'ada@corp.test', 'second');
      expect(taken?.tokenHash).toBe('second');
      expect(await find('second')).toBeNull();
    });
  });
}

// A link mailed a moment ago is on the primary, and the replica may not have it yet.
test('postgresAuthAdapter: a live row the replica does not have is found on the primary', async () => {
  await postgresAuthAdapter(client, clock).putVerification(row('fresh', 2));
  const behind: DbClient = {
    query: async () => [],
    one: async () => null,
    execute: async () => expect.unreachable('a write on the replica'),
  };
  const routed = replicatedClient(client, behind);
  await withReplicaReads(async () => {
    const adapter = postgresAuthAdapter(routed, clock);
    const found = await adapter.findVerification('password-reset', 'ada@corp.test', 'fresh');
    expect(found).toEqual(row('fresh', 2));
    // Any other read here is the replica's: without that the line above would prove nothing.
    expect(await routed.one(raw('select 1 as n'))).toBeNull();
  });
});
