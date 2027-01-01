// What `x doctor` says of LISTEN sessions, against what a server sees: the row-security watch and the
// queue wake armed as the boot arms them, on a client as it opens one, and the sessions counted in
// `pg_stat_activity`. Skips unless `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs'; // why: Bun has no mkdtemp and no recursive remove.
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import type { Role } from '@ultimat3/core';
import { db, type PostgresClient, postgresClient, raw, setDbClient, sql } from '@ultimat3/db';
import { processesFact } from './doctor-processes-probe';
import { startWorkerWake } from './role-wake';
import { armRowSecurity } from './row-security-boot';

const url = Bun.env['TEST_DATABASE_URL'] ?? '';
/** Roles and session names are server-wide: a run beside this one must not meet these. */
const BOUND = `x_doctor_listen_${String(process.pid)}`;
setDefaultTimeout(30_000);

describe.skipIf(url === '')('live · x doctor · LISTEN sessions', () => {
  const roots: string[] = [];
  let admin: PostgresClient;
  beforeAll(async () => {
    admin = postgresClient({ url, role: 'migrate', profile: { max: 1 } });
    await admin.execute(raw(`drop role if exists ${BOUND}`));
    await admin.execute(
      raw(`create role ${BOUND} login password '${BOUND}' nosuperuser nobypassrls`),
    );
  });
  afterAll(async () => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
    await admin.execute(raw(`drop role if exists ${BOUND}`));
    await admin.close();
  });

  /** How many a process of `role` is said to hold. */
  async function said(role: Role, rowSecurity: boolean): Promise<number | undefined> {
    const root = mkdtempSync(join(tmpdir(), 'x-doctor-listen-'));
    roots.push(root);
    await Bun.write(
      join(root, 'app.config.ts'),
      `export const config = { name: 'listens', database: { rowSecurity: ${String(rowSecurity)} } };\n`,
    );
    const fact = await processesFact({
      root,
      env: { DATABASE_URL: url },
      runtime: async () => undefined,
      platform: 'linux',
      cores: 1,
      read: async () => undefined,
      maxConnections: async () => undefined,
    });
    return fact.roles.find((entry) => entry.role === role)?.listen;
  }

  /** How many the server sees of a process of `role` that is up. */
  async function seen(role: Role, rowSecurity: boolean): Promise<number> {
    const at = new URL(url);
    at.username = BOUND;
    at.password = BOUND;
    const applicationName = `${BOUND}-${role}-${String(rowSecurity)}`;
    const client = postgresClient({ url: at.href, role, applicationName, profile: { max: 2 } });
    setDbClient(client);
    const disarm = await armRowSecurity(rowSecurity);
    const wake = role === 'worker' ? startWorkerWake(db()) : null;
    try {
      // Proven once a notification has crossed it, so its channels are up. A bounded wait on the wire.
      const deadline = performance.now() + 10_000;
      while (wake !== null && !wake.live()) {
        if (performance.now() > deadline) return expect.unreachable('the wake never went live');
        await new Promise((turn) => setTimeout(turn, 0));
      }
      const rows = await admin.query(
        sql`select pid from pg_stat_activity
             where application_name = ${applicationName} and query ilike 'listen%'`,
      );
      return rows.length;
    } finally {
      await wake?.stop();
      await disarm();
      setDbClient(undefined);
      await client.close();
    }
  }

  test.each([
    ['web', true, 1],
    ['web', false, 0],
    // Two listeners on one client, and one session.
    ['worker', true, 1],
    ['worker', false, 1],
  ] as const)('%s, row security %p: %d, said and seen', async (role, rowSecurity, sessions) => {
    expect(await said(role, rowSecurity)).toBe(sessions);
    expect(await seen(role, rowSecurity)).toBe(sessions);
  });
});
