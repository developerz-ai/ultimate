// `actions-cache-prune.ts` as a process, on a recorded listing: what a dry run names, what `--apply`
// deletes, and that a state it cannot read stops it before the first delete.

import { describe, expect, test } from 'bun:test';
import type { CacheEntry } from './actions-cache-prune';
import { runPrune } from './actions-cache-prune-fixture';

describe('unit · the script, run on a recorded listing', () => {
  // Shapes from the 712-entry listing of 2026-12-23: three pull requests, `main` and a release line.
  const key = 'e6505d7b684adfbdf36e7466c3451ba3a057d0f38c529b9e6505d7b684adfbdf'.slice(0, 64);
  const at = (id: number, ref: string, name: string, sizeInBytes: number): CacheEntry => ({
    id,
    ref,
    key: name,
    sizeInBytes,
    createdAt: '2026-12-14T19:00:58Z',
  });
  const recorded = [
    at(11, 'refs/pull/1748/merge', `bun-Windows-${key}`, 92_000_000),
    at(12, 'refs/pull/1748/merge', `islands-examples/dummy-${key}-${key}`, 4_000_000),
    at(13, 'refs/pull/1716/merge', `bun-macOS-${key}`, 76_000_000),
    at(14, 'refs/pull/1901/merge', `bun-Windows-${key}`, 92_000_000),
    at(15, 'refs/heads/main', `bun-Linux-${key}`, 90_000_000),
    at(16, 'refs/heads/release/32.x', `bun-Linux-${key}`, 90_000_000),
  ];
  const pulls = { 1716: 'closed', 1748: 'closed', 1901: 'open' };

  test('a dry run lists exactly what qualifies, by pull request and by entry, and deletes nothing', async () => {
    const { code, doc, deletes } = await runPrune(recorded, pulls, []);
    expect(code).toBe(0);
    expect(deletes).toEqual([]);
    expect(doc.data.apply).toBe(false);
    expect(doc.data.closedPulls).toEqual([
      { pull: 1716, entries: 1, bytes: 76_000_000 },
      { pull: 1748, entries: 2, bytes: 96_000_000 },
    ]);
    expect(doc.data.closed).toEqual(
      recorded.slice(0, 3).map(({ id, ref, key: name, sizeInBytes }) => ({
        id,
        ref,
        key: name,
        sizeInBytes,
      })),
    );
    expect(doc.data.kept).toBe(272_000_000);
    expect(doc.summary).toStartWith('would delete 3 of closed pull requests, 0 superseded');
  });

  test('--apply deletes those ids and no other', async () => {
    const { code, doc, deletes } = await runPrune(recorded, pulls, ['--apply']);
    expect(code).toBe(0);
    expect(deletes).toEqual([11, 12, 13].map((id) => `repos/{owner}/{repo}/actions/caches/${id}`));
    expect(doc.summary).toStartWith('deleted 3 of closed pull requests');
  });

  test('a pull request whose state cannot be read stops the run before the first delete', async () => {
    const { code, doc, deletes } = await runPrune(recorded, { 1716: 'closed' }, ['--apply']);
    expect(code).not.toBe(0);
    expect(deletes).toEqual([]);
    expect(doc.findings[0].code).toBe('X_ACTIONS_CACHE_API_FAILED');
    expect(doc.findings[0].cause).toContain('pull request 1748');
  });

  test('a listing of branches asks about no pull request', async () => {
    const { code, doc } = await runPrune(recorded.slice(4), {}, []);
    expect([code, doc.data.closed, doc.data.closedPulls]).toEqual([0, [], []]);
  });
});
