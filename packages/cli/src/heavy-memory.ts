// What the ledger may admit: under a cgroup cap the cap less a measured margin, the cap being the
// run's own; with none, half of the host's RAM (`memory-limit.ts` reads both cgroup versions).

import type { HeavyEnv } from './heavy-env';
import { HEAVY_MEMORY_ENV } from './heavy-env';
import { HeavyMemoryInvalidError } from './heavy-errors';
import type { MemoryLimit } from './memory-limit';
import { detectMemoryLimit, parseBytes } from './memory-limit';

/** With no cgroup cap, RAM's other half stays for the sessions, editors and servers no ledger sees. */
export const LEDGER_SHARE = 0.5;

/**
 * Under a cgroup cap, what the ledger leaves free: what a gate holds OUTSIDE every reservation at
 * its peak — the gate's own parent and the steps that reserve nothing (boundaries, errors,
 * manifest) beside `live`. MEASURED, cgroup anon peak against the ledger's capacity, this
 * repository's gate, `As of 2026-11-30`: 6.47 GB against 4.0 GB in an 8 GB cap (2.47 GB over),
 * 6.69 GB against 5.0 GB in a 10 GB cap (1.69 GB over). Rounded up from the larger.
 */
export const CGROUP_MARGIN_BYTES = 2.5 * 2 ** 30;

const MIB = 2 ** 20;

/**
 * MB the ledger admits; 0 means it is off, and only `ULTIMATE_HEAVY_MEMORY=0` says that. A cap at or
 * under the margin admits 1 MB, not 0: every heavy run then runs alone, and the checkout locks
 * (which only an on ledger takes) still keep two compilers apart. Throws `X_HEAVY_MEMORY_INVALID`
 * on a bad override.
 */
export function ledgerCapacityMb(env: HeavyEnv, limit: MemoryLimit = detectMemoryLimit()): number {
  const raw = env[HEAVY_MEMORY_ENV]?.trim();
  if (raw === undefined || raw === '')
    return Math.max(1, Math.floor(defaultShareBytes(limit) / MIB));
  if (raw === '0') return 0;
  const bytes = parseBytes(raw);
  if (bytes === undefined) throw new HeavyMemoryInvalidError(raw);
  return Math.max(1, Math.floor(bytes / MIB));
}

/**
 * The memory heavy work may take by default: a cgroup cap is the run's whole budget (coordinator
 * decision 2026-11-30, owner: "we dont want to be wasteful"), less `CGROUP_MARGIN_BYTES`; with no
 * cap, the host's RAM is shared, and half of it is offered.
 */
export const defaultShareBytes = (limit: MemoryLimit): number =>
  limit.source === 'cgroup'
    ? Math.max(0, limit.bytes - CGROUP_MARGIN_BYTES)
    : Math.max(0, limit.bytes) * LEDGER_SHARE;
