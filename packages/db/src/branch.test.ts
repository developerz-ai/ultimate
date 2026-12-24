// Single responsibility: `createBranch`, `listBranches`, `dropBranch` and `reapBranches` against
// the real embedded database (issue #1781) — `create database … template`, the comment marker and
// `pg_database` are Postgres', so each case asks the catalog what is actually there afterwards.
// The session is on `postgres`, so "this database" is `postgres` throughout.

import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { createBranch, dropBranch, listBranches, reapBranches } from './branch';
import { pgliteClient } from './pglite';
import { identifier, literal, sql } from './sql';

// A WASM compile plus an initdb, against bun's 5s default — a hang detector, not a budget.
const PGLITE_BOOT_MS = 30_000;
const client = pgliteClient();

/** The marker as it is written now: the base this clone came from, then the instant, in UTC. */
const marker = (base: string, createdAt: string): string => `ultimate:branch:${base}:${createdAt}`;

const staleIso = (): string => new Date(Date.now() - 10_000).toISOString();

/** A database made by hand, carrying `comment` — how a branch looks to every reader after it. */
async function database(name: string, comment?: string): Promise<void> {
  await client.execute(sql`create database ${identifier(name)}`);
  if (comment !== undefined) {
    await client.execute(sql`comment on database ${identifier(name)} is ${literal(comment)}`);
  }
}

/** Every database on the server that is not one initdb made. */
async function databases(): Promise<readonly string[]> {
  const rows = await client.query<{ name: string }>(sql`
    select datname as name from pg_database
    where datname not in ('postgres', 'template0', 'template1') order by datname
  `);
  return rows.map((row) => row.name);
}

afterAll(async () => {
  await client.close();
});

afterEach(async () => {
  for (const name of await databases()) {
    await client.execute(sql`drop database ${identifier(name)}`);
  }
});

describe('createBranch', () => {
  test(
    'omitting `now` still stamps createdAt with a valid, current timestamp',
    async () => {
      const before = Date.now();
      const info = await createBranch('feature_x', { client, base: 'postgres' });
      const after = Date.now();

      const createdAtMs = Date.parse(info.createdAt ?? '');
      expect(Number.isNaN(createdAtMs)).toBe(false);
      expect(createdAtMs).toBeGreaterThanOrEqual(before);
      expect(createdAtMs).toBeLessThanOrEqual(after);
      expect(await databases()).toEqual(['feature_x']);
    },
    PGLITE_BOOT_MS,
  );

  test('the comment records what the branch was cloned FROM, and so does the answer', async () => {
    // `pg_database` records no template lineage and `datdba` is shared when both apps use one
    // role, so the base is written down at creation or it is not knowable afterwards at all.
    await database('shop');
    const info = await createBranch('feature_x', {
      client,
      base: 'shop',
      now: new Date('2026-08-19T10:00:00.000Z'),
    });

    expect(info.base).toBe('shop');
    const comment = await client.one<{ comment: string }>(sql`
      select shobj_description(oid, 'pg_database') as comment
      from pg_database where datname = 'feature_x'
    `);
    expect(comment?.comment).toBe('ultimate:branch:shop:2026-08-19T10:00:00.000Z');
  });
});

describe('listBranches', () => {
  test('reads the two segments apart, and an old one-segment comment as no base', async () => {
    await database('new', marker('shop', '2026-08-19T10:00:00.000Z'));
    await database('old', 'ultimate:branch:2026-08-19T10:00:00.000Z');
    // Not a branch at all: no marker, so not listed.
    await database('unrelated', 'a database someone commented');

    // The date survives on a pre-4.x branch — `x db branch list` still shows it — and the base
    // does not, because nothing ever wrote one. Unknown, never guessed at.
    const branches = await listBranches({ client });
    expect(branches.map(({ sizeBytes: _, ...branch }) => branch)).toEqual([
      { name: 'new', base: 'shop', createdAt: '2026-08-19T10:00:00.000Z' },
      { name: 'old', base: null, createdAt: '2026-08-19T10:00:00.000Z' },
    ]);
    // `pg_database_size` answers a bigint; it arrives as a number, and a cloned database has pages.
    for (const branch of branches) expect(branch.sizeBytes).toBeGreaterThan(0);
  });
});

describe('reapBranches', () => {
  test('omitting `now` still measures age against the current time, not the epoch', async () => {
    await database('stale', marker('postgres', staleIso()));
    // Younger than the cutoff: a reaper that ignored `maxAgeMs` would drop every branch it owns.
    await database('fresh', marker('postgres', new Date().toISOString()));

    // maxAgeMs is well under the 10s the stale branch claims to be, so a `now` default that
    // silently fell back to something other than "now" (e.g. the epoch) would drop nothing; and
    // well over the time `fresh` takes to reach the reap, on a loaded machine too.
    expect(await reapBranches({ client, maxAgeMs: 5_000 })).toEqual(['stale']);
    expect(await databases()).toEqual(['fresh']);
  });

  /**
   * A comment truncated by `pg_database.description`'s own limits, or hand-edited, parses to
   * `NaN` — and `NaN > cutoff` is `false`, which is the same answer "older than the cutoff"
   * gives. So an unreadable timestamp did not merely lose its age: it reaped the database on the
   * next nightly sweep, `maxAgeMs` notwithstanding. An age nothing can read is not an old age.
   */
  test('an unparseable createdAt is skipped, not read as infinitely old', async () => {
    await database('truncated', marker('postgres', '2026-01-0'));
    await database('empty', marker('postgres', ''));
    await database('stale', marker('postgres', staleIso()));

    expect(await reapBranches({ client, maxAgeMs: 1_000 })).toEqual(['stale']);
    expect(await databases()).toEqual(['empty', 'truncated']);
  });

  /**
   * `Number.isFinite` is not the whole guard, because truncation does not always reach `NaN`:
   * `'2020-01-01T00:00'` parses fine — as *local* time, an instant up to 14 hours from the one
   * the string reads as, and never one `createBranch` wrote. `toISOString()` is the only writer
   * (`branch.ts`), so a comment that does not round trip through it is not the framework's, and
   * the reaper leaves it alone rather than acting on a date nobody wrote.
   */
  test('a finite but non-canonical createdAt is skipped too, not reaped on a date nobody wrote', async () => {
    // Both parse, both are finite, and both are far older than the cutoff — so the finite check
    // alone drops them, and only the round trip spares them.
    await database('truncated_local', marker('postgres', '2020-01-01T00:00'));
    await database('no_millis', marker('postgres', '2020-01-01T00:00:00Z'));
    await database('stale', marker('postgres', staleIso()));

    expect(await reapBranches({ client, maxAgeMs: 1_000 })).toEqual(['stale']);
    expect(await databases()).toEqual(['no_millis', 'truncated_local']);
  });
});

describe('reapBranches is a sweep of THIS database, not of the server', () => {
  /**
   * Issue #133. `listBranches` walks `pg_database` for the whole server and admits every database
   * carrying the marker, so two Ultimate apps on one Postgres plus one nightly reap is the other
   * app's branches dropped — a `DROP DATABASE` nothing recovers from and nobody asked for.
   */
  test('a branch of another database on the same server is never dropped', async () => {
    await database('postgres_branch_feat', marker('postgres', staleIso()));
    await database('analytics_branch_feat', marker('analytics', staleIso()));

    expect(await reapBranches({ client, maxAgeMs: 1_000 })).toEqual(['postgres_branch_feat']);
    expect(await databases()).toEqual(['analytics_branch_feat']);
  });

  /**
   * The safe direction, and it is what makes the change need no migration: a comment written
   * before the base was recorded reads as a branch of nothing, and a branch of nothing is not a
   * branch of this database. The next `x db branch create` writes the two-segment form.
   */
  test('a pre-4.x one-segment marker is skipped, never dropped', async () => {
    await database('legacy', `ultimate:branch:${staleIso()}`);

    expect(await reapBranches({ client, maxAgeMs: 1_000 })).toEqual([]);
    expect(await databases()).toEqual(['legacy']);
  });
});

/**
 * The boolean answers "was there a branch here?", which is the only question a reaper or a preview
 * teardown asks it. `drop database if exists` reports the same command tag either way, so
 * `affected >= 0` was `true` by construction — a constant dressed as a result.
 */
describe('dropBranch', () => {
  test('a branch that existed answers true; a name that was never a database answers false', async () => {
    await database('feature_x');

    expect(await dropBranch('feature_x', { client })).toBe(true);
    expect(await databases()).toEqual([]);
    // `if exists` is what makes the second call safe: it is sent, and it refuses nothing.
    expect(await dropBranch('feature_x', { client })).toBe(false);
  });
});

describe('reapBranches refuses a maxAgeMs that bounds nothing', () => {
  // `now - NaN` is NaN, and `createdAtMs > NaN` is false — the "old enough" answer — so
  // `maxAgeMs: NaN` (an unset env var through `Number(…)`) dropped EVERY branch of this database.
  for (const maxAgeMs of [Number.NaN, -1, Number.POSITIVE_INFINITY, 1.5]) {
    test(`maxAgeMs ${String(maxAgeMs)} throws, and no database is dropped`, async () => {
      await database('fresh', marker('postgres', staleIso()));
      await expect(reapBranches({ client, maxAgeMs })).rejects.toMatchObject({
        code: 'X_INVARIANT',
      });
      expect(await databases()).toEqual(['fresh']);
    });
  }
});
