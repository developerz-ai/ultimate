// The repo gate's own flags, read and refused in one place. `bun run verify --only lint` used to
// parse `--only` into a map nothing read and run all 20 steps, and a typo'd flag did the same:
// a narrowing that silently widens is the gate lying about what it checked.

import { BadFlagError } from '../../packages/cli/src/errors';
import { parseIntFlag } from '../../packages/cli/src/flag-number';
import { WORKER_CEILING, WORKER_FLOOR } from '../../packages/cli/src/test-workers';
import type { ShardSpec } from '../../packages/cli/src/verify-shard';
import { assertShardable, parseShard } from '../../packages/cli/src/verify-shard';
import type { VerifyStepName } from '../../packages/cli/src/verify-step';
import { VERIFY_STEP_NAMES } from '../../packages/cli/src/verify-step';
import { nearestName } from '../../packages/core/src/nearest-name';
import type { KnownFlags, ScriptArgs } from './args';
import { refuseUnknownFlags } from './args';

/**
 * The gate as it is typed at the framework root. `x verify` answers `X_NOT_IN_APP` here, so every
 * refusal and every finding this entry raises is handed this spelling for its `fix:`.
 */
export const REPO_GATE = 'bun run verify';

/** Every flag `scripts/verify.ts` reads. Anything else is refused before a step starts. */
export const VERIFY_FLAGS = [
  'json',
  'verbose',
  'workers',
  'only',
  'shard',
  'timings',
  'within',
] as const;

/**
 * The one word that may follow the script: `merge <part.json…>` folds the parts CI ran on separate
 * runners back into the gate's verdict. No word is the gate itself.
 */
export const VERIFY_SUBCOMMANDS = ['merge'] as const;

export interface VerifyArgs {
  /** The steps `--only` names, in the gate's declared order whatever order they were typed in. */
  readonly only?: readonly VerifyStepName[];
  readonly workers?: number;
  /** `--shard i/n`: one CI runner's slice of the parallel suites `--only` names. */
  readonly shard?: ShardSpec;
  /** `--timings <file>`, with `--shard`: the caller reads it, so this stays synchronous. */
  readonly timings?: string;
  /** `--within <seconds>`: all the time this run has, so a CI job sees the gate end before it does. */
  readonly withinMs?: number;
}

/** No CI job runs longer, and a number past it was meant as milliseconds. */
const DAY_SECONDS = 86_400;

const isStep = (raw: string): raw is VerifyStepName =>
  (VERIFY_STEP_NAMES as readonly string[]).includes(raw);

/** The list as it would be with each typo corrected, or the gate when an item resembles nothing. */
const fixFor = (items: readonly string[]): string => {
  // An empty item corrects to nothing — never to whichever step is nearest to ''.
  const corrected = items.map((item) =>
    isStep(item) ? item : item === '' ? undefined : nearestName(item, VERIFY_STEP_NAMES),
  );
  return corrected.every((item) => item !== undefined)
    ? `bun run verify --only ${[...new Set(corrected)].join(',')}`
    : 'bun run verify --json';
};

// Every arm is a command that runs: a bare `--only` with no step is not one.
const unknownFlagFix = (name: string, value: string | boolean | undefined): string => {
  const near = nearestName(name, VERIFY_FLAGS);
  if (near === 'only') return fixFor(typeof value === 'string' ? value.split(',') : ['']);
  if (near === 'workers') return 'bun run verify --workers 4';
  if (near === 'shard') return 'bun run verify --only unit --shard 1/3 --json';
  if (near === 'within') return 'bun run verify --only live --within 420 --json';
  if (near === 'timings') return 'bun run verify --only unit --shard 1/3 --json';
  return near === undefined ? 'bun run verify --json' : `bun run verify --${near}`;
};

/** The flags `verify` reads; the first unknown one is refused with the nearest flag's command. */
export const VERIFY_KNOWN = {
  names: VERIFY_FLAGS,
  values: ['workers', 'only', 'shard', 'timings', 'within'],
  refuse: ([name = '']: readonly string[], flags: ScriptArgs['flags']) =>
    new BadFlagError({
      flag: name,
      command: 'verify',
      reason: `unknown flag --${name}`,
      fix: unknownFlagFix(name, flags.get(name)),
    }),
} satisfies KnownFlags;

/**
 * `--only a,b,c`: the same comma list `x verify --only` takes, refused item by item. An empty item
 * (`lint,,drift`, a trailing comma, a bare `--only`) is refused too — never read as "no steps".
 */
const readOnly = (raw: string | boolean | undefined): readonly VerifyStepName[] | undefined => {
  if (raw === undefined) return undefined;
  const items = (typeof raw === 'string' ? raw : '').split(',').map((item) => item.trim());
  const unknown = items.filter((item) => !isStep(item));
  if (unknown.length === 0) return VERIFY_STEP_NAMES.filter((name) => items.includes(name));
  const named = unknown.map((item) => (item === '' ? '(none given)' : item)).join(', ');
  throw new BadFlagError({
    flag: 'only',
    command: 'verify',
    reason: `unknown step ${named}`,
    fix: fixFor(items),
  });
};

/**
 * `merge` folds the parts it is handed and runs no step, so a flag of a run would be dropped: `--only
 * lint` beside it answered for every part. The flags of a run are the ones that take a value.
 */
export function refuseRunFlags(args: ScriptArgs): void {
  const flag = VERIFY_KNOWN.values.find((name) => args.flags.has(name));
  if (flag === undefined) return;
  throw new BadFlagError({
    flag,
    command: 'verify merge',
    reason: `--${flag} is for a run of the gate, and merge folds the parts it is handed`,
    fix: 'bun run verify merge parts/*.json --json',
  });
}

/** Refuses an unknown flag or step with `X_CLI_BAD_FLAG`; never narrows to nothing. */
export function readVerifyArgs(args: ScriptArgs): VerifyArgs {
  refuseUnknownFlags(args.flags, VERIFY_KNOWN);
  const only = readOnly(args.flags.get('only'));
  // The CLI's own integer reader and bounds: `parseInt` alone dropped `abc` and `0` without a word,
  // read `4x` as 4 and accepted 5000 — `x verify --workers` refuses all four, and so does this.
  const rawWorkers = args.flags.get('workers');
  const workers =
    rawWorkers === undefined
      ? undefined
      : parseIntFlag(typeof rawWorkers === 'string' ? rawWorkers : '', {
          name: 'workers',
          command: 'verify',
          min: WORKER_FLOOR,
          max: WORKER_CEILING,
          example: 'bun run verify --workers 4',
        });

  const rawWithin = args.flags.get('within');
  const within =
    rawWithin === undefined
      ? undefined
      : parseIntFlag(typeof rawWithin === 'string' ? rawWithin : '', {
          name: 'within',
          command: 'verify',
          min: 1,
          max: DAY_SECONDS,
          example: 'bun run verify --only live --within 420 --json',
        });

  const rawShard = args.flags.get('shard');
  const timings = args.flags.get('timings');
  if (rawShard === undefined && timings !== undefined) {
    throw new BadFlagError({
      flag: 'timings',
      command: 'verify',
      reason: '--timings balances a --shard split and does nothing without one',
      fix: 'bun run verify --only unit --shard 1/3 --json',
    });
  }
  let shard: ShardSpec | undefined;
  if (rawShard !== undefined) {
    // The CLI's own two refusals, so a split this script accepts is one `x verify merge` can fold.
    shard = parseShard(typeof rawShard === 'string' ? rawShard : '', REPO_GATE);
    assertShardable(only, REPO_GATE);
  }
  return {
    ...(only === undefined ? {} : { only }),
    ...(workers === undefined ? {} : { workers }),
    ...(shard === undefined ? {} : { shard }),
    ...(typeof timings === 'string' ? { timings } : {}),
    ...(within === undefined ? {} : { withinMs: within * 1000 }),
  };
}
