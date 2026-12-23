// `actions-cache-prune.ts`: which cache entries a closed pull request left behind, which a newer one
// supersedes, which live entries it never touches, and what it says of a cache still over budget.

import { describe, expect, test } from 'bun:test';
import {
  alreadyGone,
  BUDGET_BYTES,
  budgetFindings,
  classifiedFamilies,
  closedPullEntries,
  entryOf,
  familyOf,
  pruneDecision,
  pullOf,
  pullStateOf,
  supersededEntries,
  unclassifiedFamilies,
} from './actions-cache-prune';
import { blob, entry, keys } from './actions-cache-prune-fixture';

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

describe('unit · a closed pull request`s entries are pruned, an open one`s never', () => {
  const ON = '2026-12-14T19:00:58Z';
  const bun = `bun-Windows-${'b'.repeat(64)}`;

  // GitHub scopes an entry saved on `refs/pull/N/merge` to that ref: no other branch, and no later
  // pull request, can restore it. Every other ref is a branch somebody still builds.
  test('only refs/pull/N/merge names a pull request', () => {
    expect(pullOf('refs/pull/1748/merge')).toBe(1748);
    for (const ref of [
      'refs/heads/main',
      'refs/heads/next',
      'refs/heads/release/32.x',
      'refs/pull/1748/head',
      'refs/pull/1748/merge/x',
      'refs/heads/refs/pull/1748/merge',
      'refs/pull/0/merge',
      'refs/pull//merge',
      'refs/pull/12a/merge',
      '',
    ]) {
      expect({ [ref]: pullOf(ref) }).toEqual({ [ref]: undefined });
    }
  });

  test('every entry of a closed one goes, whatever its key; an open one keeps all of its own', () => {
    const closed = [
      entry(bun, ON, 'refs/pull/1748/merge'),
      entry('a-key-no-family-knows', ON, 'refs/pull/1748/merge'),
    ];
    const kept = [
      entry(bun, ON, 'refs/pull/1901/merge'),
      entry(bun, ON, 'refs/heads/main'),
      entry(bun, ON, 'refs/pull/1748/head'),
    ];
    expect(closedPullEntries([...kept, ...closed], new Set([1748]))).toEqual(closed);
    // Nobody said closed, so nothing qualifies: an unread state is never a licence to delete.
    expect(closedPullEntries([...kept, ...closed], new Set())).toEqual([]);
    const decision = pruneDecision([...kept, ...closed], Date.parse(ON), new Set([1748]));
    expect(decision.closed).toEqual(closed);
    expect(decision.dead).toEqual([]);
    expect(decision.retained).toEqual(kept);
  });

  test('an entry both closed and superseded is counted once', () => {
    const older = entry('test-timings-1-1', '2026-12-01T00:00:00Z', 'refs/pull/1748/merge');
    const newer = entry('test-timings-2-1', '2026-12-02T00:00:00Z', 'refs/pull/1748/merge');
    const decision = pruneDecision([older, newer], Date.parse(ON), new Set([1748]));
    expect(decision.closed).toEqual([older, newer]);
    expect(decision.dead).toEqual([]);
    expect(decision.retained).toEqual([]);
  });

  test('stale blobs are spared when the closed entries alone bring the cache under budget', () => {
    const stale = blob('a'.repeat(64), '2026-01-01T00:00:00Z', 100);
    const big = { ...entry(bun, ON, 'refs/pull/1748/merge'), sizeInBytes: BUDGET_BYTES };
    expect(pruneDecision([stale, big], Date.parse(ON)).blobDead).toEqual([stale]);
    expect(pruneDecision([stale, big], Date.parse(ON), new Set([1748])).blobDead).toEqual([]);
  });

  // gh writes a hint to stderr after a pull request read, and `run()` hands both streams back.
  test('a state is read for the pull request asked about, or not at all', () => {
    const hint = 'hint: if you need to wait for this pull request to be closed, use this instead';
    expect(pullStateOf(1748, 'pull 1748 is closed')).toBe('closed');
    expect(pullStateOf(1748, `pull 1748 is open\n${hint}`)).toBe('open');
    for (const output of ['', hint, 'closed', 'pull 17480 is closed', 'pull 1748 is merged']) {
      expect({ [output]: pullStateOf(1748, output) }).toEqual({ [output]: undefined });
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
