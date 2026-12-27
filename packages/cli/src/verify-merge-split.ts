// Whether the parts of one split step add up to that step: every shard once, of one corpus, whose
// files partition it. Asked by the merge's verdict and by its coverage, so no number is given of a
// split the merge refuses.

import type { PartStep } from './verify-part-step';
import { corpusHash } from './verify-shard';

/** Said of every absent gap, so it can never be mistaken for a failure the part reported. */
export const NEVER_ARRIVED =
  'its result never arrived — its CI job never ran or never uploaded (cancelled before a step, or no runner acquired); this is not a failure it reported';

/** One part's report of one step. */
export interface Entry {
  readonly part: string;
  readonly step: PartStep;
}

/** A gap before it is worded as a finding, whose fix names the command that merged. */
export interface SplitFault {
  readonly kind: 'present' | 'absent';
  readonly cause: string;
}
const present = (cause: string): SplitFault => ({ kind: 'present', cause });

/** The split a step's shards claim: of how many, how often each arrived, and which never did. */
const shardsOf = (steps: readonly PartStep[]) => {
  const total = Math.max(...steps.map((step) => step.shard?.total ?? 0));
  const seen = new Map<number, number>();
  for (const step of steps) {
    const index = step.shard?.index ?? 0;
    seen.set(index, (seen.get(index) ?? 0) + 1);
  }
  const missing = Array.from({ length: total }, (_, i) => i + 1).filter((i) => !seen.has(i));
  return { total, seen, missing };
};

/**
 * The shards' `files` must PARTITION the corpus they all hashed: each file in exactly one shard,
 * and the union hashing to `corpusHash`. Agreeing on the hash is not agreeing on the split — shard
 * 1/2 round-robin beside 2/2 with `--timings` ran one file twice and another nowhere, green.
 */
function partitionFaults(name: string, sharded: readonly Entry[]): readonly SplitFault[] {
  const counts = new Map<string, number>();
  for (const entry of sharded) {
    for (const file of entry.step.shard?.files ?? []) counts.set(file, (counts.get(file) ?? 0) + 1);
  }
  const twice = [...counts].filter(([, count]) => count > 1).map(([file]) => file);
  const found: SplitFault[] = [];
  if (twice.length > 0) {
    found.push(present(`step "${name}" ran ${twice.join(', ')} in more than one shard`));
  }
  // A list's fingerprint, not a credential: what the shards ran against what they all counted.
  const ranCorpus = corpusHash([...counts.keys()]);
  const countedCorpus = sharded[0]?.step.shard?.corpusHash;
  if (ranCorpus !== countedCorpus) {
    found.push(
      present(
        `step "${name}"'s shards ran ${String(counts.size)} distinct file(s), which is not the corpus they hashed — some file ran in no shard; every shard must split one list the same way (all with --timings, or none)`,
      ),
    );
  }
  return found;
}

/** Why the entries of one step are not one whole step: what the merge refuses and no number is of. */
export function splitFaults(name: string, entries: readonly Entry[]): readonly SplitFault[] {
  const sharded = entries.filter((entry) => entry.step.shard !== undefined);
  const faults: SplitFault[] = [];
  if (entries.length > Math.max(1, sharded.length)) {
    faults.push(
      present(
        `step "${name}" is reported by ${String(entries.length)} parts (${entries
          .map((entry) => entry.part)
          .join(', ')}) — each step belongs to one job, or to one full set of shards`,
      ),
    );
  }
  if (sharded.length === 0) return faults;
  const totals = new Set(sharded.map((entry) => entry.step.shard?.total));
  const hashes = new Set(sharded.map((entry) => entry.step.shard?.corpusHash));
  if (totals.size > 1) {
    faults.push(present(`step "${name}" mixes splits of ${[...totals].join(' and ')} shards`));
  }
  if (hashes.size > 1) {
    faults.push(
      present(
        `step "${name}"'s shards counted ${String(hashes.size)} different corpora — every job must check out the same commit`,
      ),
    );
  }
  const { total, seen, missing } = shardsOf(sharded.map((entry) => entry.step));
  const doubled = [...seen].filter(([, count]) => count > 1).map(([index]) => index);
  if (missing.length > 0) {
    faults.push({
      kind: 'absent',
      cause: `step "${name}" is missing shard(s) ${missing.map((i) => `${String(i)}/${String(total)}`).join(', ')}: ${NEVER_ARRIVED}`,
    });
  }
  if (doubled.length > 0) {
    faults.push(present(`step "${name}" has shard(s) ${doubled.join(', ')} more than once`));
  }
  // Only over a complete, single-corpus set — any fault above already explains a partial union.
  return faults.length === 0 ? partitionFaults(name, sharded) : faults;
}
