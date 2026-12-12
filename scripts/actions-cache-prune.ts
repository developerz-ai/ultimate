#!/usr/bin/env bun
// Keep this repository's Actions cache under GitHub's 10 GB cap: delete each entry a newer one on
// the same ref and key family supersedes, where only the newest is ever restored, plus stale
// content-addressed buildkit blobs when the cache is over budget. A dry run unless `--apply`; red
// when what stays is still over budget, so the scheduled run is itself the alarm.
//
//   bun run scripts/actions-cache-prune.ts [--apply] [--json]

import { isJsonObject } from '../packages/core/src/json-object';
import { flagBool, parseScriptArgs } from './lib/args';
import type { Finding, ScriptResult } from './lib/log';
import { report } from './lib/log';
import { repoRoot, run } from './lib/run';
import { ScriptError } from './lib/script-error';

export interface CacheEntry {
  readonly id: number;
  readonly ref: string;
  readonly key: string;
  readonly sizeInBytes: number;
  readonly createdAt: string;
  /** Present on buildkit layers; older GHES responses omit it, and those are never reclaimed. */
  readonly lastAccessedAt?: string;
}

/** A buildkit layer carries its own access time; deletion is by age, never by key supersession. */
export type BlobCacheEntry = CacheEntry;

/**
 * The key prefixes whose newest entry per ref is the only one ever restored. CodeQL's default setup
 * saves a ~1.1 GB overlay base per push to `main` and deletes none: nine of them (10.1 GB) filled
 * the cap on 2026-11-18 and evicted every install cache. The other families come from ci.yml: a
 * `bun-<os>-` entry is keyed on bun.lock, `test-timings-` and `islands-` restore only the newest via
 * restore-keys, and `pglite-snapshot-` reads only its exact key. Content-addressed keys (buildkit
 * layers) are never listed here: many of those are live at once. Run 46693385433 deleted none and
 * stayed at 8.13 GB because these accumulating families were not classified at all.
 */
export const SUPERSEDED_PREFIXES = [
  'codeql-overlay-base-database-',
  'bun-Linux-',
  'bun-macOS-',
  'bun-Windows-',
  'test-timings-',
  'pglite-snapshot-',
  'islands-',
] as const;

/** Under GitHub's 10 GB cap with room for one more CodeQL base before eviction starts. */
export const BUDGET_BYTES = 8_000_000_000;

// Only buildkit's mode=max layers are reclaimed; other content-addressed keys stay.
const BLOB_PREFIX = 'buildkit-blob-1-sha256:';

// Seven days untouched: a quiet branch rebuild fetches layers from the registry instead.
export const STALE_BLOB_AGE_MS = 7 * 86_400_000;

// One pass frees at most a quarter of the residue, so no sweep drops the live set.
export const RECLAIM_CAP = 0.25;

/**
 * The part of a key that entries superseding each other share. Each family's trailing identity
 * has a different shape, so match explicitly instead of trusting one generic trailing-hex rule:
 * a key that does not match its family's shape is never deleted by guesswork.
 *
 * CodeQL's 16-hex config hash and language stay in the family, so another configuration's base is
 * never the one deleted. `test-timings-` ends in `<run id>-<attempt>`, `islands-` in the two
 * hashFiles digests (the first is the lockfile hash, so it must be stripped too), and
 * `pglite-snapshot-` in the version and snapshot hash. The app prefix stays on islands and
 * snapshots, so one app's cache is never deleted to supersede another's.
 */
const FAMILY_SHAPES: readonly {
  readonly prefix: string;
  readonly shape: RegExp;
  readonly family?: string;
}[] = [
  {
    prefix: 'codeql-overlay-base-database-',
    shape: /^(.*-[0-9a-f]{16}-[a-z-]+-\d+\.\d+\.\d+)-[0-9a-f]{40}-\d+-\d+$/,
  },
  { prefix: 'bun-Linux-', shape: /^(bun-Linux-)[0-9a-f]{64}$/ },
  { prefix: 'bun-macOS-', shape: /^(bun-macOS-)[0-9a-f]{64}$/ },
  { prefix: 'bun-Windows-', shape: /^(bun-Windows-)[0-9a-f]{64}$/ },
  // A new run's attempt supersedes every earlier run's, whatever its attempt number.
  { prefix: 'test-timings-', shape: /^(test-timings-)\d+-\d+$/, family: 'test-timings-' },
  { prefix: 'pglite-snapshot-', shape: /^(pglite-snapshot-\S+?-)\d+\.\d+\.\d+-[0-9a-f]{64}$/ },
  { prefix: 'islands-', shape: /^(islands-\S+-)[0-9a-f]{64}-[0-9a-f]{64}$/ },
];

export const familyOf = (key: string): string | undefined => {
  for (const { prefix, shape, family: familyOverride } of FAMILY_SHAPES) {
    if (!key.startsWith(prefix)) continue;
    const matched = shape.exec(key);
    const family = matched === null ? undefined : (familyOverride ?? matched[1]);
    return family === undefined ? undefined : `${prefix}\u0000${family}`;
  }
  return undefined;
};

/** The prefix an unclassified key belongs to, for the over-budget diagnostic. */
export const unclassifiedOf = (key: string): string | undefined =>
  SUPERSEDED_PREFIXES.find((prefix) => key.startsWith(prefix));

/** Every entry an entry with the same ref and family, created later, makes dead. */
export const supersededEntries = (entries: readonly CacheEntry[]): CacheEntry[] => {
  const newest = new Map<string, CacheEntry>();
  const dead: CacheEntry[] = [];
  const ordered = [...entries].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const entry of ordered) {
    const family = familyOf(entry.key);
    if (family === undefined) continue;
    const group = `${entry.ref}\u0000${family}`;
    if (newest.has(group)) dead.push(entry);
    else newest.set(group, entry);
  }
  return dead;
};

/**
 * One `gh api` cache object, or undefined for anything that is not one. `last_accessed_at` is
 * optional because older GHES responses omit it: an entry without one is never reclaimed.
 */
export const entryOf = (value: unknown): CacheEntry | undefined => {
  if (!isJsonObject(value)) return undefined;
  const { id, ref, key, size_in_bytes: size, created_at: createdAt } = value;
  if (typeof id !== 'number' || typeof ref !== 'string' || typeof key !== 'string')
    return undefined;
  if (typeof size !== 'number' || typeof createdAt !== 'string') return undefined;
  const { last_accessed_at: accessedAt } = value;
  return {
    id,
    ref,
    key,
    sizeInBytes: size,
    createdAt,
    ...(typeof accessedAt === 'string' ? { lastAccessedAt: accessedAt } : {}),
  };
};

export const blobEntries = (entries: readonly CacheEntry[]): BlobCacheEntry[] =>
  entries.filter((entry): entry is BlobCacheEntry => entry.key.startsWith(BLOB_PREFIX));

export const blobAgeMs = (entry: BlobCacheEntry, now: number): number =>
  entry.lastAccessedAt === undefined
    ? Number.NEGATIVE_INFINITY
    : now - Date.parse(entry.lastAccessedAt);

/**
 * Reclaim the oldest untouched blobs, and only while the cache is over budget. A content-addressed
 * blob is one member of a live set, so age is the only safe basis: never `familyOf`, never a count.
 * Access times before the first buildkit cache writes are dates too, so a missing or malformed one
 * is never guessed at and never deleted.
 */
export const staleBlobEntries = (
  entries: readonly CacheEntry[],
  now: number,
  keptBytes?: number,
): BlobCacheEntry[] => {
  if (keptBytes !== undefined && keptBytes <= BUDGET_BYTES) return [];
  const stale = blobEntries(entries)
    .filter((entry) => blobAgeMs(entry, now) >= STALE_BLOB_AGE_MS)
    .sort((a, b) => blobAgeMs(a, now) - blobAgeMs(b, now));
  if (keptBytes === undefined) return stale;
  const cap = Math.max(
    (keptBytes - BUDGET_BYTES) * RECLAIM_CAP,
    stale[0]?.sizeInBytes ?? Number.POSITIVE_INFINITY,
  );
  const out: BlobCacheEntry[] = [];
  let freed = 0;
  for (const entry of stale) {
    if (freed + entry.sizeInBytes > cap) break;
    out.push(entry);
    freed += entry.sizeInBytes;
  }
  return out;
};

const apiFailed = (what: string, output: string): ScriptError =>
  new ScriptError({
    code: 'X_ACTIONS_CACHE_API_FAILED',
    cause: `gh could not ${what}: ${output.split('\n')[0] ?? ''}`,
    fix: 'gh auth status && gh api repos/{owner}/{repo}/actions/cache/usage   # a token with actions: write',
  });

const listEntries = async (root: string): Promise<CacheEntry[]> => {
  const listed = await run(
    [
      'gh',
      'api',
      '--paginate',
      'repos/{owner}/{repo}/actions/caches?per_page=100',
      '--jq',
      '.actions_caches[]',
    ],
    { cwd: root },
  );
  if (!listed.ok) throw apiFailed('list the Actions caches', listed.output);
  const lines = listed.output.split('\n').filter((line) => line.trim().length > 0);
  return lines.map((line) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw apiFailed('read a cache entry as JSON', line);
    }
    const entry = entryOf(parsed);
    if (entry === undefined) throw apiFailed('read a cache entry', line);
    return entry;
  });
};

const gb = (bytes: number): string => `${(bytes / 1e9).toFixed(2)} GB`;

/** GitHub evicted the entry between the listing and the delete: the outcome wanted, not a failure. */
export const alreadyGone = (output: string): boolean => /HTTP 404/.test(output);

const overBudget = (
  kept: number,
  unclassified: readonly string[],
  classified: readonly string[],
): Finding => ({
  code: 'X_ACTIONS_CACHE_OVER_BUDGET',
  cause: `${gb(kept)} of Actions cache stays after pruning, over the ${gb(BUDGET_BYTES)} budget under GitHub's 10 GB cap: entries are evicted before CI restores them${unclassified.length === 0 ? `; retained classified families: ${classified.join(', ') || 'none reported'}` : `; unclassified key families still present: ${unclassified.join(', ')}`}`,
  fix:
    unclassified.length === 0
      ? 'bun run scripts/actions-cache-prune.ts --json   # then shrink the largest retained cache'
      : 'bun run scripts/actions-cache-prune.ts --json   # then classify the largest unclassified family in FAMILY_SHAPES, or shrink that cache',
  at: 'scripts/actions-cache-prune.ts',
});

/**
 * The whole green/red decision, kept pure so a test can pin both sides without `gh`: an empty list
 * makes `report()` exit 0 and the workflow close its alarm; a finding makes it exit 1 and the
 * workflow's final step fail the run so the health row sees it.
 */
export const budgetFindings = (
  kept: number,
  unclassified: readonly string[],
  classified: readonly string[] = [],
): readonly Finding[] => (kept > BUDGET_BYTES ? [overBudget(kept, unclassified, classified)] : []);

/** Rank retained cache families by bytes, so the largest source of pressure is visible. */
const rankedFamilies = (
  entries: readonly CacheEntry[],
  label: (entry: CacheEntry) => string | undefined,
): string[] => {
  const groups = new Map<string, { count: number; bytes: number }>();
  for (const entry of entries) {
    const name = label(entry);
    if (name === undefined) continue;
    const group = groups.get(name) ?? { count: 0, bytes: 0 };
    group.count += 1;
    group.bytes += entry.sizeInBytes;
    groups.set(name, group);
  }
  return [...groups.entries()]
    .sort((a, b) => b[1].bytes - a[1].bytes || a[0].localeCompare(b[0]))
    .slice(0, 10)
    .map(
      ([name, group]) =>
        `${name.slice(0, 80)} (${String(group.count)}, ${String(group.bytes)} bytes)`,
    );
};

export const unclassifiedFamilies = (entries: readonly CacheEntry[]): string[] =>
  rankedFamilies(entries, (entry) => {
    if (familyOf(entry.key) !== undefined) return undefined;
    const digest = entry.key.indexOf('sha256:');
    return (
      unclassifiedOf(entry.key) ??
      (digest === -1 ? entry.key : `${entry.key.slice(0, digest)}sha256:*`)
    );
  });

export const classifiedFamilies = (entries: readonly CacheEntry[]): string[] =>
  rankedFamilies(entries, (entry) => familyOf(entry.key)?.split('\u0000')[1]);

/** The full delete decision, pure so a test can pin the whole prune without `gh` or a clock. */
export const pruneDecision = (
  entries: readonly CacheEntry[],
  now: number,
): {
  readonly dead: CacheEntry[];
  readonly blobDead: BlobCacheEntry[];
  readonly retained: CacheEntry[];
} => {
  const dead = supersededEntries(entries);
  const deadIds = new Set(dead.map((entry) => entry.id));
  const afterSuperseded = entries.filter((entry) => !deadIds.has(entry.id));
  const beforeBlobs = afterSuperseded.reduce((sum, entry) => sum + entry.sizeInBytes, 0);
  const blobDead = staleBlobEntries(afterSuperseded, now, beforeBlobs);
  const blobIds = new Set(blobDead.map((entry) => entry.id));
  return {
    dead,
    blobDead,
    retained: afterSuperseded.filter((entry) => !blobIds.has(entry.id)),
  };
};

const prune = async (root: string, apply: boolean): Promise<ScriptResult> => {
  const entries = await listEntries(root);
  const { dead, blobDead, retained } = pruneDecision(entries, Date.now());
  const unclassified = unclassifiedFamilies(retained);
  const classified = classifiedFamilies(retained);
  for (const entry of apply ? [...dead, ...blobDead] : []) {
    const deleted = await run(
      ['gh', 'api', '-X', 'DELETE', `repos/{owner}/{repo}/actions/caches/${entry.id}`],
      { cwd: root },
    );
    if (!deleted.ok && !alreadyGone(deleted.output)) {
      throw apiFailed(`delete cache ${entry.id} (${entry.key})`, deleted.output);
    }
  }
  const total = entries.reduce((sum, entry) => sum + entry.sizeInBytes, 0);
  const freed = total - retained.reduce((sum, entry) => sum + entry.sizeInBytes, 0);
  const kept = total - freed;
  const findings = budgetFindings(kept, unclassified, classified);
  return {
    ok: findings.length === 0,
    script: 'actions-cache-prune',
    summary: `${apply ? 'deleted' : 'would delete'} ${dead.length} superseded and ${blobDead.length} stale buildkit blobs of ${entries.length} cache entries (${gb(freed)}); ${gb(kept)} stays; unclassified: ${unclassified.length === 0 ? 'none' : unclassified.join(', ')}`,
    findings,
    data: {
      apply,
      total,
      freed,
      kept,
      superseded: dead.map((entry) => entry.key),
      reclaimedBlobs: blobDead.map((entry) => entry.key),
      unclassified,
    },
  };
};

if (import.meta.main) {
  const args = parseScriptArgs(Bun.argv.slice(2), {
    names: ['apply'],
    refuse: (unknown) =>
      new ScriptError({
        code: 'X_CLI_BAD_FLAG',
        cause: `actions-cache-prune reads --apply and --json only, and was given --${unknown.join(', --')}`,
        fix: 'bun run scripts/actions-cache-prune.ts --json   # then --apply',
      }),
  });
  try {
    report(await prune(repoRoot(), flagBool(args, 'apply')), args.json);
  } catch (error) {
    if (!(error instanceof ScriptError)) throw error;
    const { code, cause, fix } = error;
    report(
      {
        ok: false,
        script: 'actions-cache-prune',
        summary: 'the Actions cache could not be pruned',
        findings: [{ code, cause, fix }],
      },
      args.json,
    );
  }
}
