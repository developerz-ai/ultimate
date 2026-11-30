// The memory this process may really use: the binding cgroup limit, else the host's RAM. A leaf:
// the worker planner (`test-workers.ts`) and the machine ledger (`heavy-memory.ts`) both plan from
// it, so a run inside a 16 GB cap is never sized for the 64 GB host around it.

// why: Bun exposes no total-memory or free-memory primitive.
import { freemem, totalmem } from 'node:os';
import type { ReadFile } from './cgroup-read';
import { cgroupLines, numeric, readOrNothing, smallest, v1Chain, v2Chain } from './cgroup-read';

/**
 * v1 writes "unlimited" as a page-rounded 2^63 - 1 (9223372036854771712 on 4 KiB pages). Anything
 * at or past 2^62 bytes is that sentinel, not a cap: no machine has 4 EiB.
 */
const V1_UNLIMITED_FLOOR = 2 ** 62;

/** v2: the smallest numeric `memory.max` from the mount root down to this process's cgroup. */
const v2Limit = (lines: readonly string[], read: ReadFile): number | undefined =>
  smallest((v2Chain(lines, read) ?? []).map((dir) => numeric(read(`${dir}/memory.max`))));

/** v1: `memory.limit_in_bytes` along the memory controller's own hierarchy, the sentinel dropped. */
const v1Limit = (lines: readonly string[], read: ReadFile): number | undefined =>
  smallest(
    (v1Chain(lines, 'memory', read) ?? []).map((dir) => {
      const limit = numeric(read(`${dir}/memory.limit_in_bytes`));
      return limit !== undefined && limit < V1_UNLIMITED_FLOOR ? limit : undefined;
    }),
  );

/** The binding cgroup memory limit, bytes; `undefined` when no cgroup (v2 or v1) caps this process. */
export function cgroupLimitBytes(read: ReadFile = readOrNothing): number | undefined {
  const lines = cgroupLines(read);
  return smallest([v2Limit(lines, read), v1Limit(lines, read)]);
}

/** What a plan is sized from, and which of the two figures it was — every plan line prints both. */
export interface MemoryLimit {
  readonly bytes: number;
  readonly source: 'cgroup' | 'machine';
}

/** The limit from the two readings: no default, so `undefined` always means "no cgroup cap". */
export const memoryLimit = (host: number, limit: number | undefined): MemoryLimit =>
  limit !== undefined && limit <= host
    ? { bytes: limit, source: 'cgroup' }
    : { bytes: host, source: 'machine' };

/** This process's own limit: the host's RAM and the cgroup's cap, read now. */
export const detectMemoryLimit = (read: ReadFile = readOrNothing): MemoryLimit =>
  memoryLimit(totalmem(), cgroupLimitBytes(read));

/** `MemAvailable` where Linux reports it: reclaimable cache counted as available, as the kernel does. */
const memAvailable = (read: ReadFile): number | undefined => {
  const match = /^MemAvailable:\s+(\d+) kB/m.exec(read('/proc/meminfo') ?? '');
  return match === null ? undefined : Number(match[1]) * 1024;
};

/** Memory a new process could get now on the machine: `MemAvailable`, else `freemem()`. */
export const availableMemoryBytes = (read: ReadFile = readOrNothing): number =>
  memAvailable(read) ?? freemem();

/** A `memory.stat` counter, bytes; 0 when absent. */
const stat = (text: string, key: string): number =>
  Number(new RegExp(`^${key} (\\d+)$`, 'm').exec(text)?.[1] ?? 0);

/**
 * What a cgroup dir still grants: its limit less what it holds, the reclaimable page cache excluded.
 * Shared memory (tmpfs, `shmem`) is counted in the cache figure but never reclaimed without swap,
 * so it stays charged: a 10 GiB cap holding 6 GiB of tmpfs has 4 GiB left, not 10.
 */
const headroom = (
  limit: number | undefined,
  usage: number | undefined,
  cache: number,
  shmem: number,
): number | undefined =>
  limit === undefined || usage === undefined
    ? undefined
    : Math.max(0, limit - (usage - Math.max(0, cache - shmem)));

/** v2: `memory.max` less `memory.current`, `file` the cache and `shmem` its unreclaimable part. */
const v2Headroom = (dir: string, read: ReadFile): number | undefined => {
  const text = read(`${dir}/memory.stat`) ?? '';
  return headroom(
    numeric(read(`${dir}/memory.max`)),
    numeric(read(`${dir}/memory.current`)),
    stat(text, 'file'),
    stat(text, 'shmem'),
  );
};

/** v1: `memory.limit_in_bytes` less `memory.usage_in_bytes`; the hierarchical cache counters. */
const v1Headroom = (dir: string, read: ReadFile): number | undefined => {
  const limit = numeric(read(`${dir}/memory.limit_in_bytes`));
  const text = read(`${dir}/memory.stat`) ?? '';
  return headroom(
    limit !== undefined && limit < V1_UNLIMITED_FLOOR ? limit : undefined,
    numeric(read(`${dir}/memory.usage_in_bytes`)),
    stat(text, 'total_cache'),
    stat(text, 'total_shmem'),
  );
};

/**
 * Memory a new worker could get NOW: the least of the machine's `MemAvailable` and every capped
 * cgroup's headroom along this process's chain, v2 and v1. Read when a batch is admitted, so a
 * run beside a step that grew narrows instead of pushing its cage into the OOM killer. Infinite
 * when nothing reports.
 */
export const liveAvailableBytes = (read: ReadFile = readOrNothing): number => {
  const lines = cgroupLines(read);
  return (
    smallest([
      memAvailable(read),
      ...(v2Chain(lines, read) ?? []).map((dir) => v2Headroom(dir, read)),
      ...(v1Chain(lines, 'memory', read) ?? []).map((dir) => v1Headroom(dir, read)),
    ]) ?? Number.POSITIVE_INFINITY
  );
};

const UNITS: Readonly<Record<string, number>> = {
  '': 1,
  b: 1,
  k: 1024,
  kb: 1024,
  kib: 1024,
  m: 1024 ** 2,
  mb: 1024 ** 2,
  mib: 1024 ** 2,
  g: 1024 ** 3,
  gb: 1024 ** 3,
  gib: 1024 ** 3,
};

/**
 * `3g` → 3 GiB. Binary units whatever the spelling, because the reader is sizing against RSS and
 * RSS is pages. `undefined` for anything else — the caller refuses it with the value in the cause,
 * rather than a typo silently meaning "the default".
 */
export const parseBytes = (raw: string): number | undefined => {
  // Trimmed first: `\s*` on both sides of an optional unit split one run of spaces two ways, which
  // was quadratic on a long one.
  const match = /^(\d+(?:\.\d+)?)\s*([a-z]*)$/i.exec(raw.trim());
  if (match === null) return undefined;
  const unit = (match[2] ?? '').toLowerCase();
  if (!Object.hasOwn(UNITS, unit)) return undefined;
  const bytes = Math.floor(Number(match[1]) * (UNITS[unit] as number));
  return Number.isFinite(bytes) && bytes > 0 ? bytes : undefined;
};
