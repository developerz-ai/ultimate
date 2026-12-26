// Single responsibility: an image rolled back to an OLDER build meets a ledger holding migrations
// the newer build applied. The pre-upgrade migrate Job must let that rollback through — apply
// nothing, say what it found — and still refuse every ledger that is not a rollback.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { setDbClient } from './client';
import { type RecordingClient, recordingClient } from './fake';
import { type LedgerRow, type Migration, migrate, migrationChecksum } from './migrate';
import { destructiveBit, ledgerAheadOfBuild } from './migrate-rollback';

const migration = (id: string): Migration => ({
  id,
  name: id.slice(15),
  up: `create table "${id.slice(15)}" ("id" uuid primary key);`,
  down: `drop table "${id.slice(15)}";`,
});

const posts = migration('20260101000000_posts');
const tags = migration('20260201000000_tags');

const row = (of: Migration | string, appVersion = '1.5.0'): LedgerRow => {
  const id = typeof of === 'string' ? of : of.id;
  return {
    id,
    name: id.slice(15),
    checksum: typeof of === 'string' ? 'sha256:from-a-newer-build' : migrationChecksum(of),
    applied_at: '2026-01-01T00:00:00.000Z',
    app_version: appVersion,
    duration_ms: 4,
  };
};

let client: RecordingClient;

beforeEach(() => {
  client = recordingClient();
  setDbClient(client);
}); // The ambient client is process state: left installed, the next file on a shared worker
// starts with this file's fake as its `db()`.
afterEach(() => setDbClient(undefined));

const conflictOf = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
  } catch (error) {
    return (error as { code: string }).code;
  }
  return expect.unreachable('expected X_MIGRATION_CONFLICT, the migrator accepted the ledger');
};

describe('migrate · a rollback to an older image', () => {
  test('rows newer than every migration this build ships are accepted: nothing applied, each named', async () => {
    const newer = ['20260301000000_comments', '20260302000000_likes'];
    client.on(/from x_migrations/, {
      rows: [row(posts), row(tags), ...newer.map((id) => row(id, '1.6.0'))],
    });

    const report = await migrate({ migrations: [posts, tags], appVersion: '1.5.0', client });

    expect(report.applied).toEqual([]);
    expect(report.ahead).toEqual(newer);
    expect(client.texts.some((text) => text === 'BEGIN ISOLATION LEVEL READ COMMITTED')).toBe(
      false,
    );
    expect(client.texts.some((text) => text.includes('insert into x_migrations'))).toBe(false);
  });

  test('an ordinary ledger reports nothing ahead', async () => {
    client.on(/from x_migrations/, { rows: [row(posts)] });
    const report = await migrate({ migrations: [posts, tags], appVersion: '1.5.0', client });
    expect(report.ahead).toEqual([]);
    expect(report.applied.map((applied) => applied.id)).toEqual([tags.id]);
  });

  test('an unknown row OLDER than the newest shipped migration is still a conflict', async () => {
    // Between two migrations this build ships: a deleted or renamed migration, not a rollback.
    client.on(/from x_migrations/, {
      rows: [row(posts), row('20260115000000_deleted'), row(tags)],
    });
    expect(await conflictOf(() => migrate({ migrations: [posts, tags], client }))).toBe(
      'X_MIGRATION_CONFLICT',
    );
  });

  test('one older unknown row beside newer ones refuses the whole ledger', async () => {
    client.on(/from x_migrations/, {
      rows: [row(posts), row('20260115000000_deleted'), row(tags), row('20260301000000_new')],
    });
    expect(await conflictOf(() => migrate({ migrations: [posts, tags], client }))).toBe(
      'X_MIGRATION_CONFLICT',
    );
  });

  test('newer rows while this build still has a migration to apply are a conflict, not a rollback', async () => {
    // `tags` never ran here, so this build's schema is not the one the database holds.
    client.on(/from x_migrations/, { rows: [row(posts), row('20260301000000_new')] });
    expect(await conflictOf(() => migrate({ migrations: [posts, tags], client }))).toBe(
      'X_MIGRATION_CONFLICT',
    );
  });

  test('a build shipping no migrations at all is never read as a rollback', () => {
    expect(ledgerAheadOfBuild([row('20260301000000_new')], [])).toBeUndefined();
  });

  test('an edited migration the build ships is still a conflict under a rollback', async () => {
    const edited: Migration = { ...tags, up: 'create table "tags" ("id" uuid, "x" text);' };
    client.on(/from x_migrations/, { rows: [row(posts), row(tags), row('20260301000000_new')] });
    expect(await conflictOf(() => migrate({ migrations: [posts, edited], client }))).toBe(
      'X_MIGRATION_CONFLICT',
    );
  });
});

describe('migrate · a rollback over a destructive migration', () => {
  const ALLOW = 'ROLLBACK_ALLOW_DESTRUCTIVE';
  const dropped = '20260301000000_drop_legacy';
  const added = '20260302000000_add_likes';
  const flagged = (
    id: string,
    destructive: boolean | null,
  ): LedgerRow & {
    destructive: boolean | null;
  } => ({ ...row(id, '1.6.0'), destructive });

  beforeEach(() => {
    delete Bun.env[ALLOW];
  });

  const codeOf = async (run: () => Promise<unknown>): Promise<{ code: string; fix: string }> => {
    try {
      await run();
    } catch (error) {
      const { code, fix } = error as { code: string; fix: string };
      return { code, fix };
    }
    return expect.unreachable('expected a refusal, the migrator accepted the rollback');
  };

  test('a row the newer build marked destructive refuses before anything serves', async () => {
    client.on(/from x_migrations/, {
      rows: [row(posts), row(tags), flagged(dropped, true), flagged(added, false)],
    });
    const refusal = await codeOf(() => migrate({ migrations: [posts, tags], client }));
    expect(refusal.code).toBe('X_MIGRATION_ROLLBACK_DESTRUCTIVE');
    // The fix names the row to write into the override, never a placeholder the operator guesses.
    expect(refusal.fix).toContain(`ROLLBACK_ALLOW_DESTRUCTIVE=${dropped}`);
    expect(client.texts.some((text) => text === 'BEGIN ISOLATION LEVEL READ COMMITTED')).toBe(
      false,
    );
  });

  test('additive rows ahead are let through as before', async () => {
    client.on(/from x_migrations/, { rows: [row(posts), row(tags), flagged(added, false)] });
    const report = await migrate({ migrations: [posts, tags], client });
    expect(report.ahead).toEqual([added]);
  });

  test('the override passes only the row it names', async () => {
    const second = '20260303000000_drop_tags_body';
    client.on(/from x_migrations/, {
      rows: [row(posts), row(tags), flagged(dropped, true), flagged(second, true)],
    });
    Bun.env[ALLOW] = dropped;
    const refusal = await codeOf(() => migrate({ migrations: [posts, tags], client }));
    expect(refusal.code).toBe('X_MIGRATION_ROLLBACK_DESTRUCTIVE');
    expect(refusal.fix).toContain(second);
    // The fix names every destructive row, the one already allowed too: the variable is replaced whole.
    expect(refusal.fix).toContain(`=${dropped},${second}`);

    Bun.env[ALLOW] = `${dropped}, ${second}`;
    const report = await migrate({ migrations: [posts, tags], client });
    expect(report.ahead).toEqual([dropped, second]);
  });

  test('a null bit — a row written before the ledger kept one — keeps the warning, never refuses', async () => {
    client.on(/from x_migrations/, {
      rows: [row(posts), row(tags), flagged(dropped, null), row('20260304000000_older_ledger')],
    });
    const report = await migrate({ migrations: [posts, tags], client });
    expect(report.ahead).toEqual([dropped, '20260304000000_older_ledger']);
  });

  test('destructiveBit is what the ledger records at apply', () => {
    expect(destructiveBit({ ...posts, up: 'alter table "posts" drop column "body";' })).toBe(true);
    expect(destructiveBit(posts)).toBe(false);
  });
});
