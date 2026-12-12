// `actions-cache-prune.ts`: which cache entries a newer one supersedes, which stale buildkit
// blobs it reclaims when the cache is over budget, and which live entries it never touches.

import { describe, expect, test } from 'bun:test';
import { join } from 'node:path'; // why: Bun ships no path API.
import { tempTree } from '@ultimat3/testing';
import type { BlobCacheEntry, CacheEntry } from './actions-cache-prune';
import {
  alreadyGone,
  BUDGET_BYTES,
  blobAgeMs,
  blobEntries,
  budgetFindings,
  classifiedFamilies,
  entryOf,
  familyOf,
  pruneDecision,
  STALE_BLOB_AGE_MS,
  staleBlobEntries,
  supersededEntries,
  unclassifiedFamilies,
} from './actions-cache-prune';

let next = 0;
const entry = (key: string, createdAt: string, ref = 'refs/heads/main'): CacheEntry => {
  next += 1;
  return { id: next, ref, key, sizeInBytes: 1, createdAt };
};
const blob = (
  digest: string,
  accessedAt: string,
  sizeInBytes: number,
  createdAt = accessedAt,
): BlobCacheEntry => ({
  ...entry(`buildkit-blob-1-sha256:${digest}`, createdAt),
  sizeInBytes,
  lastAccessedAt: accessedAt,
});
const keys = (entries: readonly CacheEntry[]): string[] => entries.map((e) => e.key).sort();

describe('unit · a superseded cache entry is pruned, a live one never', () => {
  test('only the newest CodeQL overlay base per ref and language stays', () => {
    const base = 'codeql-overlay-base-database-1-c801913f1ee29663-javascript-2.27.4-';
    const older = `${base}4ed847b5a6b18291c52d310247e7959d0b0d59a7-44247094773-1`;
    const oldest = `${base}b69f8ed913434bd4cb1cd9e8c190f86b43d7f02f-44246243231-1`;
    const dead = supersededEntries([
      entry(
        `${base}084da633e8372fd825f5a062c0883e576c5217d5-44261531405-1`,
        '2026-11-18T08:01:32Z',
      ),
      entry(older, '2026-11-18T06:08:19Z'),
      entry(oldest, '2026-11-18T06:02:09Z'),
      // Another language, and another query configuration: each its own newest.
      entry(
        `${base.replace('javascript', 'actions')}${'a'.repeat(40)}-1-1`,
        '2026-11-18T01:00:00Z',
      ),
      entry(
        `${base.replace('c801913f1ee29663', '0123456789abcdef')}${'b'.repeat(40)}-1-1`,
        '2026-11-18T01:00:00Z',
      ),
    ]);
    expect(keys(dead)).toEqual([older, oldest]);
  });

  test('an older lockfile install cache is dead, per OS and per ref', () => {
    const dead = supersededEntries([
      entry(`bun-Linux-${'8'.repeat(64)}`, '2026-11-18T00:08:33Z'),
      entry(`bun-Linux-${'6'.repeat(64)}`, '2026-11-16T22:29:32Z'),
      entry(`bun-macOS-${'6'.repeat(64)}`, '2026-11-16T22:51:33Z'),
      entry(`bun-Linux-${'6'.repeat(64)}`, '2026-11-16T22:00:00Z', 'refs/pull/1229/merge'),
    ]);
    expect(keys(dead)).toEqual([`bun-Linux-${'6'.repeat(64)}`]);
    expect(dead[0]?.ref).toBe('refs/heads/main');
  });

  test('an older test-timings entry per attempt is dead; the newest run stays', () => {
    const current = 'test-timings-16473932481-1';
    const dead = supersededEntries([
      entry(current, '2026-11-18T08:01:32Z'),
      entry('test-timings-16473932481-2', '2026-11-18T08:01:32Z'),
      entry('test-timings-16472991102-1', '2026-11-18T06:08:19Z'),
      // Same run id on a pull request is a different ref, so its newest stays.
      entry('test-timings-16472991102-1', '2026-11-18T06:08:19Z', 'refs/pull/1234/merge'),
    ]);
    // Two saves of the newest run collapse to one; every earlier run is dead. Both newest saves
    // share a timestamp, so assert the set rather than which one won the tie.
    expect(keys(dead)).toHaveLength(2);
    expect(keys(dead)).toContain('test-timings-16472991102-1');
    expect(dead.every((one) => one.ref === 'refs/heads/main')).toBe(true);
  });

  test('island and PGlite caches keep one newest entry per app', () => {
    const lock = 'a'.repeat(64);
    const oldLock = 'b'.repeat(64);
    const src = 'c'.repeat(64);
    const oldSrc = 'd'.repeat(64);
    const dead = supersededEntries([
      entry(`islands-examples/dummy-${lock}-${src}`, '2026-11-18T08:00:00Z'),
      entry(`islands-examples/dummy-${oldLock}-${src}`, '2026-11-18T06:00:00Z'),
      entry(`islands-examples/dummy-${lock}-${oldSrc}`, '2026-11-17T06:00:00Z'),
      // Another app's cache is a different family, never superseded by this one.
      entry(`islands-dummy/docs-site-${lock}-${src}`, '2026-11-17T06:00:00Z'),
      entry(`pglite-snapshot-examples/dummy-1.1.2-${'e'.repeat(64)}`, '2026-11-18T08:00:00Z'),
      entry(`pglite-snapshot-examples/dummy-1.1.1-${'1'.repeat(64)}`, '2026-11-18T06:00:00Z'),
      entry(`pglite-snapshot-dummy/docs-site-1.1.1-${'f'.repeat(64)}`, '2026-11-17T06:00:00Z'),
    ]);
    expect(keys(dead)).toEqual([
      `islands-examples/dummy-${lock}-${oldSrc}`,
      `islands-examples/dummy-${oldLock}-${src}`,
      `pglite-snapshot-examples/dummy-1.1.1-${'1'.repeat(64)}`,
    ]);
  });

  test('content-addressed and unknown keys are never pruned, however many there are', () => {
    expect(
      supersededEntries([
        entry('buildkit-blob-1-sha256:c7fc3c15bb8d72cd599c70751a0122653d', '2026-11-18T00:00:00Z'),
        entry('buildkit-blob-1-sha256:d96cd1276e66e6978c9bdce199c79ca80f', '2026-11-17T00:00:00Z'),
        // One digest only: not the two-digest island shape.
        entry('islands-examples/dummy-0123456789abcdef', '2026-11-18T00:00:00Z'),
        entry('islands-examples/dummy-fedcba9876543210', '2026-11-17T00:00:00Z'),
      ]),
    ).toEqual([]);
    expect(familyOf('buildkit-blob-1-sha256:c7fc3c15bb8d72cd599c70751a0122653d')).toBeUndefined();
  });
  test('malformed keys cannot displace or be displaced by valid keys', () => {
    const sha = 'a'.repeat(64);
    const pairs = [
      [`islands-examples/dummy-${sha}-${sha}`, 'islands-examples/dummy-a-b'],
      [`pglite-snapshot-examples/dummy-1.2.3-${sha}`, 'pglite-snapshot-examples/dummy-1.2.3'],
      [`bun-Linux-${sha}`, `bun-Linux-${'a'.repeat(41)}`],
      [
        `codeql-overlay-base-database-1-c801913f1ee29663-javascript-2.27.4-${'a'.repeat(40)}-1-1`,
        `codeql-overlay-base-database-1-c801913f1ee29663-javascript-...-${'a'.repeat(40)}-1-1`,
      ],
    ];
    for (const [valid, malformed] of pairs) {
      if (valid === undefined || malformed === undefined) continue;
      expect(familyOf(malformed)).toBeUndefined();
      expect(
        supersededEntries([entry(valid, '2026-01-01'), entry(malformed, '2026-01-02')]),
      ).toEqual([]);
      expect(
        supersededEntries([entry(malformed, '2026-01-01'), entry(valid, '2026-01-02')]),
      ).toEqual([]);
    }
  });
});

describe('unit · an over-budget run names what it could not prune', () => {
  test('a 0-delete residue is attributed to the families still present', () => {
    const entries = [
      entry('buildkit-blob-1-sha256:abc', '2026-11-18T00:00:00Z'),
      entry('buildkit-blob-1-sha256:def', '2026-11-18T00:00:00Z'),
      entry('npm-Linux-foo', '2026-11-18T00:00:00Z'),
      entry('npm-Linux-other', '2026-11-18T00:00:00Z'),
      entry('test-timings-not-a-run-id', '2026-11-18T00:00:00Z'),
    ];
    expect(supersededEntries(entries)).toEqual([]);
    expect(unclassifiedFamilies(entries)).toEqual([
      'buildkit-blob-1-sha256:* (2, 2 bytes)',
      'npm-Linux-foo (1, 1 bytes)',
      'npm-Linux-other (1, 1 bytes)',
      'test-timings- (1, 1 bytes)',
    ]);
  });

  test('a classified family contributes no residue', () => {
    expect(
      unclassifiedFamilies([
        entry(`bun-Linux-${'8'.repeat(64)}`, '2026-11-18T00:00:00Z'),
        entry('test-timings-16473932481-1', '2026-11-18T00:00:00Z'),
      ]),
    ).toEqual([]);
  });
  test('the largest retained bytes take precedence over entry counts', () => {
    const small = Array.from({ length: 10 }, (_, i) => [
      entry(`unknown-${i}`, '2026-01-01'),
      entry(`unknown-${i}`, '2026-01-01'),
    ]).flat();
    const large = { ...entry('large', '2026-01-01'), sizeInBytes: 8_100_000_000 };
    expect(unclassifiedFamilies([...small, large])[0]).toContain('large');
  });

  test('retained classified families report their bytes', () => {
    const current = { ...entry(`bun-Linux-${'b'.repeat(64)}`, '2026-01-02'), sizeInBytes: 200 };
    const families = classifiedFamilies([current]);
    expect(families.join(' ')).toContain('bun-Linux-');
    expect(families.join(' ')).toContain('200');
    expect(budgetFindings(BUDGET_BYTES + 1, [], families)[0]?.cause).toContain('bun-Linux-');
    expect(budgetFindings(BUDGET_BYTES + 1, [], families)[0]?.fix).not.toContain('unclassified');
  });
});

describe('unit · stale buildkit blobs are reclaimed only when the cache is over budget', () => {
  const NOW = '2026-12-10T12:00:00.000Z';
  const ago = (days: number): string => new Date(Date.parse(NOW) - days * 86_400_000).toISOString();

  test('a blob entry keeps its last access time, absent from the old five fields', () => {
    const raw = {
      id: 1,
      ref: 'refs/heads/main',
      key: `buildkit-blob-1-sha256:${'a'.repeat(64)}`,
      size_in_bytes: 5,
      created_at: NOW,
      last_accessed_at: ago(3),
    };
    expect(entryOf(raw)).toEqual({
      id: 1,
      ref: 'refs/heads/main',
      key: raw.key,
      sizeInBytes: 5,
      createdAt: NOW,
      lastAccessedAt: ago(3),
    });
    const withoutAccess = entryOf({
      id: 1,
      ref: 'refs/heads/main',
      key: `buildkit-blob-1-sha256:${'a'.repeat(64)}`,
      size_in_bytes: 5,
      created_at: NOW,
    });
    expect(withoutAccess).toEqual({
      id: 1,
      ref: 'refs/heads/main',
      key: `buildkit-blob-1-sha256:${'a'.repeat(64)}`,
      sizeInBytes: 5,
      createdAt: NOW,
    });
    expect('lastAccessedAt' in (withoutAccess ?? {})).toBe(false);
  });

  test('familyOf and the superseded sweep leave content-addressed blobs alone', () => {
    const old = blob('b'.repeat(64), ago(90), 7);
    const newer = blob('c'.repeat(64), NOW, 7);
    expect(familyOf(old.key)).toBeUndefined();
    expect(blobEntries([old, newer])).toEqual([old, newer]);
    expect(supersededEntries([old, newer])).toEqual([]);
  });

  test('age is measured from last access, not creation', () => {
    const touched = blob('d'.repeat(64), NOW, 5, ago(400));
    const untouched = blob('e'.repeat(64), ago(400), 5, ago(400));
    expect(blobAgeMs(touched, Date.parse(NOW))).toBe(0);
    expect(staleBlobEntries([touched, untouched], Date.parse(NOW))).toEqual([untouched]);
  });

  test('access in the last seven days keeps a blob, however old its creation', () => {
    const fresh = blob('f'.repeat(64), ago(6), 7, ago(400));
    expect(staleBlobEntries([fresh], Date.parse(NOW))).toEqual([]);
  });

  test('a stale blob is old enough to reclaim without touching a fresh one', () => {
    const stale = blob('1'.repeat(64), ago(8), 6);
    const fresh = blob('2'.repeat(64), ago(1), 6);
    expect(STALE_BLOB_AGE_MS).toBe(7 * 86_400_000);
    expect(staleBlobEntries([stale, fresh], Date.parse(NOW))).toEqual([stale]);
  });

  test('reclaim selects the oldest blobs until the overage is covered', () => {
    const oldFirst = blob('3'.repeat(64), ago(100), 6);
    const mid = blob('4'.repeat(64), ago(50), 6);
    const newest = blob('5'.repeat(64), ago(8), 6);
    expect(staleBlobEntries([newest, mid, oldFirst], Date.parse(NOW)).length).toBe(3);
    const over = [newest, mid, oldFirst];
    const bounded = staleBlobEntries(over, Date.parse(NOW), BUDGET_BYTES + 1);
    expect(bounded).toEqual([oldFirst]);
    const forty = blob('9'.repeat(64), ago(100), 40);
    expect(staleBlobEntries([newest, mid, forty], Date.parse(NOW), BUDGET_BYTES + 40)).toEqual([
      forty,
    ]);
  });

  test('a just-over-budget residue of stale blobs is reclaimed and goes green', () => {
    const stale = Array.from({ length: 599 }, (_, i) =>
      blob(String(i).padStart(64, '0'), ago(8 + (i % 20)), 3_423_124),
    );
    const fixed: CacheEntry = {
      id: 1000,
      ref: 'refs/heads/main',
      key: 'v0-1-a',
      sizeInBytes: BUDGET_BYTES - 599 * 3_423_124 + 40_000_000,
      createdAt: ago(30),
    };
    const over = [fixed, ...stale];
    expect(over.reduce((n, e) => n + e.sizeInBytes, 0)).toBe(BUDGET_BYTES + 40_000_000);
    expect(supersededEntries(over)).toEqual([]);
    expect(staleBlobEntries(over, Date.parse(NOW)).length).toBe(599);

    const total = over.reduce((n, e) => n + e.sizeInBytes, 0);
    const reclaim = staleBlobEntries(over, Date.parse(NOW), total);
    expect(reclaim.length).toBeGreaterThan(0);
    expect(reclaim.every((b) => (b.lastAccessedAt ?? '') < ago(7))).toBe(true);
    expect(reclaim.reduce((n, e) => n + e.sizeInBytes, 0)).toBeGreaterThanOrEqual(40_000_000);
    const decision = pruneDecision(over, Date.parse(NOW));
    expect(decision.dead).toEqual([]);
    expect(decision.blobDead.length).toBeGreaterThan(0);
    expect(decision.retained).toContain(fixed);
    const keptAfter = decision.retained.reduce((n, e) => n + e.sizeInBytes, 0);
    expect(budgetFindings(keptAfter, [])).toEqual([]);
    expect(
      budgetFindings(
        over.reduce((n, e) => n + e.sizeInBytes, 0),
        [],
      ),
    ).toHaveLength(1);
  });

  test('apply deletes selected stale blobs and reports success', async () => {
    await using tree = tempTree('cache-prune-');
    const bin = join(tree.path, 'bin');
    const log = join(tree.path, 'deletes');
    const entries = [
      {
        id: 1,
        ref: 'refs/heads/main',
        key: 'fixed',
        size_in_bytes: BUDGET_BYTES,
        created_at: '2020-01-01',
      },
      {
        id: 2,
        ref: 'refs/heads/main',
        key: 'buildkit-blob-1-sha256:old',
        size_in_bytes: 100,
        created_at: '2020-01-01',
        last_accessed_at: '2020-01-01',
      },
      {
        id: 3,
        ref: 'refs/heads/main',
        key: 'buildkit-blob-1-sha256:new',
        size_in_bytes: 40,
        created_at: '2021-01-01',
        last_accessed_at: '2021-01-01',
      },
    ];
    await Bun.write(join(tree.path, 'entries'), entries.map((e) => JSON.stringify(e)).join('\n'));
    await Bun.write(
      join(bin, 'gh'),
      '#!/bin/sh\nif [ "$2" = "-X" ]; then echo "$4" >> "$GH_LOG"; else /bin/cat "$GH_ENTRIES"; fi\n',
    );
    await tree.spawn(['chmod', '+x', join(bin, 'gh')]).exited;
    const child = tree.spawn(
      [process.execPath, join(import.meta.dir, 'actions-cache-prune.ts'), '--apply', '--json'],
      {
        env: {
          ...Bun.env,
          PATH: `${bin}:${Bun.env['PATH'] ?? ''}`,
          GH_LOG: log,
          GH_ENTRIES: join(tree.path, 'entries'),
        },
      },
    );
    const [code, output, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect([code, stderr]).toEqual([0, '']);
    expect(JSON.parse(output).ok).toBe(true);
    expect((await Bun.file(log).text()).trim().split('\n')).toEqual([
      'repos/{owner}/{repo}/actions/caches/2',
      'repos/{owner}/{repo}/actions/caches/3',
    ]);
  });

  test('a just-under-budget cache keeps even its stale blobs', () => {
    const stale = blob('6'.repeat(64), ago(90), BUDGET_BYTES - 1);
    expect(staleBlobEntries([stale], Date.parse(NOW), BUDGET_BYTES - 1)).toEqual([]);
    expect(pruneDecision([stale], Date.parse(NOW)).blobDead).toEqual([]);
    expect(budgetFindings(BUDGET_BYTES - 1, [])).toEqual([]);
  });

  test('a genuinely over-cap total of fresh entries stays red with one runnable finding', () => {
    const fresh = blob('8'.repeat(64), ago(1), BUDGET_BYTES + 1);
    const decision = pruneDecision([fresh], Date.parse(NOW));
    expect(decision.blobDead).toEqual([]);
    expect(decision.dead).toEqual([]);
    const retained = decision.retained;
    const findings = budgetFindings(
      retained.reduce((n, e) => n + e.sizeInBytes, 0),
      unclassifiedFamilies(retained),
      classifiedFamilies(retained),
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe('X_ACTIONS_CACHE_OVER_BUDGET');
    expect(findings[0]?.cause).toContain('buildkit-blob-1-sha256:*');
    expect(findings[0]?.fix).toContain('scripts/actions-cache-prune.ts --json');
  });

  test('a fresh superseded family is deleted without reclaiming a live blob', () => {
    const prefix = 'codeql-overlay-base-database-1-c801913f1ee29663-javascript-2.27.4-';
    const older = entry(`${prefix}${'a'.repeat(40)}-1-1`, ago(10));
    const newest = entry(`${prefix}${'b'.repeat(40)}-1-1`, ago(1));
    const live = blob('7'.repeat(64), ago(1), 500);
    const decision = pruneDecision([older, newest, live], Date.parse(NOW));
    expect(keys(decision.dead)).toEqual([older.key]);
    expect(decision.blobDead).toEqual([]);
    expect(decision.retained).toEqual([newest, live]);
  });
});

describe('unit · the budget decides whether the scheduled run is green', () => {
  const residue = ['buildkit-blob-1-sha256:* (3)'];

  test('the cap leaves room for one more CodeQL base', () => {
    expect(BUDGET_BYTES).toBe(8_000_000_000);
  });

  test('at or under budget there is no finding, so report() exits 0', () => {
    expect(budgetFindings(BUDGET_BYTES, residue)).toEqual([]);
    expect(budgetFindings(BUDGET_BYTES - 1, residue)).toEqual([]);
    expect(budgetFindings(BUDGET_BYTES, [])).toEqual([]);
  });

  test('over budget exactly one finding names the residue, so report() exits 1', () => {
    const findings = budgetFindings(BUDGET_BYTES + 1, residue);
    expect(findings).toHaveLength(1);
    const finding = findings[0];
    expect(finding?.code).toBe('X_ACTIONS_CACHE_OVER_BUDGET');
    expect(finding?.cause).toContain('over the 8.00 GB budget');
    expect(finding?.cause).toContain(residue[0] as string);
    expect(finding?.fix).toContain('scripts/actions-cache-prune.ts --json');
    expect(budgetFindings(BUDGET_BYTES + 1, []).map((f) => f.code)).toEqual([
      'X_ACTIONS_CACHE_OVER_BUDGET',
    ]);
  });
});

describe('unit · a gh cache object is read, or refused', () => {
  test('the five fields it needs, renamed', () => {
    expect(
      entryOf({ id: 3, ref: 'r', key: 'k', size_in_bytes: 9, created_at: 't', version: 'x' }),
    ).toEqual({ id: 3, ref: 'r', key: 'k', sizeInBytes: 9, createdAt: 't' });
  });

  test('a missing or mistyped field is no entry', () => {
    expect(entryOf({ id: '3', ref: 'r', key: 'k', size_in_bytes: 9, created_at: 't' })).toBe(
      undefined,
    );
    expect(entryOf({ id: 3, ref: 'r', key: 'k', created_at: 't' })).toBe(undefined);
    expect(entryOf(null)).toBe(undefined);
  });
});

describe('unit · a delete that lost the race to eviction is no failure', () => {
  test('a 404 is already gone; any other refusal is not', () => {
    expect(alreadyGone('gh: Not Found (HTTP 404)')).toBe(true);
    expect(alreadyGone('gh: Resource not accessible by integration (HTTP 403)')).toBe(false);
  });
});
