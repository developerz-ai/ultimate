// `actions-cache-prune.ts` on buildkit blobs: content-addressed, so none supersedes another, and a
// stale one is reclaimed only while the cache is over its budget.

import { describe, expect, test } from 'bun:test';
import type { CacheEntry } from './actions-cache-prune';
import {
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
import { blob, entry, keys, runPrune } from './actions-cache-prune-fixture';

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
    const main = { ref: 'refs/heads/main', createdAt: '2020-01-01' };
    const { code, doc, deletes, stderr } = await runPrune(
      [
        { ...main, id: 1, key: 'fixed', sizeInBytes: BUDGET_BYTES },
        {
          ...main,
          id: 2,
          key: 'buildkit-blob-1-sha256:old',
          sizeInBytes: 100,
          lastAccessedAt: '2020-01-01',
        },
        {
          ...main,
          id: 3,
          key: 'buildkit-blob-1-sha256:new',
          sizeInBytes: 40,
          createdAt: '2021-01-01',
          lastAccessedAt: '2021-01-01',
        },
      ],
      {},
      ['--apply'],
    );
    expect([code, stderr]).toEqual([0, '']);
    expect(doc.ok).toBe(true);
    expect(deletes).toEqual([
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
