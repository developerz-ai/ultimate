// When a session was born, by a clock every replica shares: `revokeSessionsCreatedBefore` after a leak
// must also end what a replica with a wrong clock opened. A real server's clock against two of ours.
//
// Skips unless `TEST_DATABASE_URL` is set. Each case gets a database of its own.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import type { PostgresClient } from '@ultimat3/db';
import { type Auth, defineAuth } from './auth';
import { asInProduction } from './auth-fixture';
import { postgresAuthAdapter } from './builtin-adapter';
import { LIVE_SETUP_MS, LIVE_URL, type LiveDatabase, liveDatabase } from './live-database-fixture';
import { revokeSessionsCreatedBefore } from './revocation';
import { createSession, rotateSession } from './session';

const HOUR = 3_600_000;

describe.skipIf(LIVE_URL === '')('live · a session opened on a replica with a wrong clock', () => {
  let db: LiveDatabase | undefined;
  let client: PostgresClient;
  let id: string;

  beforeEach(async () => {
    // The cutoff sweep is database-wide, so a fresh user alone would not isolate its count.
    db = await liveDatabase('session_birth');
    client = db.connect('replicas');
    id = crypto.randomUUID();
    await postgresAuthAdapter(client).createUser({
      id,
      email: `${id}@corp.test`,
      passwordHash: null,
      orgId: null,
      roles: [],
      createdAt: new Date(),
    });
  }, LIVE_SETUP_MS);
  afterEach(async () => {
    const opened = db;
    db = undefined;
    await opened?.drop();
  });

  const serverNow = async (): Promise<Date> => {
    const row = await client.one<{ readonly at: Date | string }>({
      text: 'select clock_timestamp() as at',
      values: [],
    });
    return new Date(row?.at ?? 0);
  };
  const replica = async (skewMs: number): Promise<Auth> => {
    const clock = frozenClock((await serverNow()).getTime() + skewMs);
    return defineAuth({ adapter: postgresAuthAdapter(client, clock), clock });
  };

  test('an hour ahead, it does not outlive the sweep an incident is answered with', async () => {
    const [ahead, right] = [await replica(HOUR), await replica(0)];
    const { session } = await asInProduction(() => createSession(ahead.sessions, { userId: id }));
    expect(session.createdAt.getTime()).toBeLessThanOrEqual((await serverNow()).getTime());
    // Nor does the one it is rotated into there.
    const again = await asInProduction(() => rotateSession(ahead.sessions, session));
    expect(again.session.createdAt).toEqual(session.createdAt);
    // The next millisecond: the column is finer than a `Date`.
    const before = new Date((await serverNow()).getTime() + 1);
    const swept = await revokeSessionsCreatedBefore(right, before, 'leaked secret');
    expect(swept).toBe(1);
    expect(await right.adapter.listSessions(id)).toEqual([]);
  });

  test('an hour behind, it was born when its own clock said: a sweep ends one too many, never one too few', async () => {
    const behind = await replica(-HOUR);
    const { session } = await asInProduction(() => createSession(behind.sessions, { userId: id }));
    expect(session.createdAt).toEqual(behind.clock.now());
  });

  test('under test the clock a suite froze is the one that is stored', async () => {
    const frozen = await replica(24 * HOUR);
    const { session } = await createSession(frozen.sessions, { userId: id });
    expect(session.createdAt).toEqual(frozen.clock.now());
    expect((await frozen.adapter.getSession(session.id))?.createdAt).toEqual(frozen.clock.now());
  });
});
