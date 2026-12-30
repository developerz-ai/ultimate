// `x verify --only <step> --shard i/n`: one CI job's slice of a parallel test step, and the facts
// `x verify merge` needs to prove that n jobs' slices were the whole corpus exactly once.
//
// The split is a PURE function of the sorted file list, n and (optionally) a timings file — never
// of the machine, the clock or the order a glob yielded — so job 3 of 8 is the same files on every
// runner, and a failing shard reproduces locally with the same flags.

import { renderFixShellArg, UltimateError } from '@ultimat3/core';
import { CryptoHasher } from 'bun';
import type { ShardFacts } from './output';
import type { VerifyStepName } from './verify-step';
import { GATE_COMMAND } from './verify-step';

/** `x verify --shard` asked for a split the gate cannot make. */
export class VerifyShardInvalidError extends UltimateError {
  constructor(input: { reason: string; fix?: string; command?: string }) {
    const command = input.command ?? GATE_COMMAND;
    super({
      code: 'X_VERIFY_SHARD_INVALID',
      cause: `${command} --shard: ${input.reason}`,
      fix: input.fix ?? `${command} --only unit --shard 1/4 --json`,
    });
  }
}

/**
 * The steps a shard may split: every suite that runs test files. `live` and `e2e` stay ONE process
 * inside a shard — serial is about one machine's replication slot and browser, and each CI runner
 * starts its own — so their slices split across runners, never across workers.
 */
export const SHARDABLE_STEPS: readonly VerifyStepName[] = [
  'unit',
  'contract',
  'live',
  'job',
  'e2e',
];

export interface ShardSpec {
  /** 1-based, as a CI matrix counts. */
  readonly index: number;
  readonly total: number;
}

/**
 * `3/8` → `{ index: 3, total: 8 }`, refused unless `1 <= i <= n`. `command` is the gate as the
 * caller was invoked, so the refusal's fix runs where it was raised.
 */
export function parseShard(raw: string, command: string = GATE_COMMAND): ShardSpec {
  const match = /^\s*(\d+)\s*\/\s*(\d+)\s*$/.exec(raw);
  const index = match === null ? Number.NaN : Number(match[1]);
  const total = match === null ? Number.NaN : Number(match[2]);
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(total) || total < 1 || index < 1) {
    throw new VerifyShardInvalidError({ reason: `"${raw}" is not i/n (e.g. 2/4)`, command });
  }
  if (index > total) {
    throw new VerifyShardInvalidError({
      reason: `shard ${String(index)} does not exist in a ${String(total)}-way split (1..${String(total)})`,
      fix: `${command} --only unit --shard ${renderFixShellArg(`${String(total)}/${String(total)}`, '<i/n>')} --json`,
      command,
    });
  }
  return { index, total };
}

/**
 * The steps a shard run may name: every one must be shardable. Refused with the step named, and a
 * fix that keeps the shardable ones — `live`/`e2e` belong in a job of their own.
 */
export function assertShardable(
  only: readonly VerifyStepName[] | undefined,
  command: string = GATE_COMMAND,
): void {
  if (only === undefined || only.length === 0) {
    throw new VerifyShardInvalidError({
      reason: 'a shard is one slice of ONE parallel step and needs --only to name it',
      command,
    });
  }
  const refused = only.filter((step) => !SHARDABLE_STEPS.includes(step));
  if (refused.length > 0) {
    const kept = only.filter((step) => SHARDABLE_STEPS.includes(step));
    throw new VerifyShardInvalidError({
      reason: `${refused.join(', ')} cannot be split (only ${SHARDABLE_STEPS.join(', ')}); run ${
        refused.length === 1 ? 'it' : 'them'
      } in a job of its own without --shard`,
      fix:
        kept.length === 0
          ? `${command} --only ${renderFixShellArg(refused.join(','), '<step,step>')} --json`
          : `${command} --only ${renderFixShellArg(kept.join(','), '<step,step>')} --shard 1/4 --json`,
      command,
    });
  }
}

/** sha256 of the sorted list, one path a line: equal across shards iff they split one corpus. */
export const corpusHash = (files: readonly string[]): string => {
  const hasher = new CryptoHasher('sha256');
  hasher.update([...files].sort().join('\n'));
  return hasher.digest('hex');
};

/** Per-file durations in ms — `{ "path": ms }`, as in Bun's `--timings` file's `files`. */
export type Timings = Readonly<Record<string, number>>;

/**
 * What a file costs by `timings`; one they do not know, their mean. Without timings, 1. Not the median:
 * most test files are quick and a few are slow, so a unit whose new files weighed the median was dealt
 * a third less than it took, and its last shard ended the run.
 */
export function costBy(files: readonly string[], timings: Timings): (file: string) => number {
  const known = files
    .map((file) => timings[file])
    .filter((ms): ms is number => typeof ms === 'number' && Number.isFinite(ms) && ms >= 0);
  const mean = known.length === 0 ? 1 : known.reduce((sum, ms) => sum + ms, 0) / known.length;
  return (file) => {
    const ms = Object.hasOwn(timings, file) ? timings[file] : undefined;
    return typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? ms : mean;
  };
}

/**
 * Which files shard `index` of `total` runs. Greedy longest-first: each group, costliest first (ties
 * by path), goes to the shard with the least total so far (ties to the lowest index). A group costs
 * the sum of its files by `timings`; a file they do not know costs their mean, so a new file
 * cannot pile onto one job. Without timings every file costs the same.
 *
 * `groups` are files no split may part, and default to one file each — without timings that is
 * round-robin over the sorted list. An app's unit step hands the processes of its coverage run
 * (`coverageSlices`): a file's function coverage is the best ONE process reached, so its tests on
 * two runners would read lower than on one.
 */
export function shardFiles(
  files: readonly string[],
  spec: ShardSpec,
  timings: Timings = {},
  groups: readonly (readonly string[])[] = [...new Set(files)].map((file) => [file]),
): ShardFacts {
  const sorted = [...new Set(files)].sort();
  const cost = costBy(sorted, timings);
  const order = groups
    .map((group) => ({
      first: [...group].sort()[0] ?? '',
      group,
      cost: group.reduce((sum, file) => sum + cost(file), 0),
    }))
    .sort((a, b) => b.cost - a.cost || (a.first < b.first ? -1 : a.first > b.first ? 1 : 0));
  const loads = Array.from({ length: spec.total }, () => 0);
  const picked = new Set<string>();
  for (const { group, cost: load } of order) {
    const lightest = loads.indexOf(Math.min(...loads));
    loads[lightest] = (loads[lightest] as number) + load;
    if (lightest === spec.index - 1) for (const file of group) picked.add(file);
  }
  return {
    index: spec.index,
    total: spec.total,
    corpusHash: corpusHash(sorted),
    files: sorted.filter((file) => picked.has(file)),
  };
}

/** A timings file, or a refusal naming it — a CI job must not silently fall back to round-robin. */
export async function readTimings(path: string, command: string = GATE_COMMAND): Promise<Timings> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    throw new VerifyShardInvalidError({
      reason: `--timings ${path} does not exist`,
      fix: 'bun test --timings=timings.json --update-timings   # writes it, then commit or cache it',
      command,
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await file.text());
  } catch {
    parsed = undefined;
  }
  // Bun's own `--update-timings` writes `{ "version": 1, "files": { "path": ms } }`; a bare map
  // is accepted too.
  if (typeof parsed === 'object' && parsed !== null && 'files' in parsed) {
    parsed = (parsed as { files: unknown }).files;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new VerifyShardInvalidError({
      reason: `--timings ${path} is not a JSON object of { "path": ms }`,
      fix: 'bun test --timings=timings.json --update-timings',
      command,
    });
  }
  return parsed as Timings;
}
