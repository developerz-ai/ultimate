// Which of `x build`'s flags each target reads, and the refusal of one it does not. Apart from the
// command's body: the table is the whole answer, and every new flag is a row in it.

import type { BuildTarget } from './cmd-build';
import { BadFlagError } from './errors';
import type { ParsedArgs } from './parse';
import { PREBUILT_DIR } from './serve-prebuilt-paths';
import { quoteArg } from './shell-quote';
import { LASTMOD_RECORD } from './sitemap-lastmod';

const RECORD_FLAG = 'record-lastmod';

/** `--record-lastmod`: the dates of an image something else builds (`sitemap-lastmod-record.ts`). */
export const recordsLastmod = (args: ParsedArgs): boolean => args.flags.get(RECORD_FLAG) === true;

/** The flags only some targets read. */
const TARGET_SCOPED_FLAGS = [
  'tag',
  'out',
  'platform',
  'preflight',
  'capture',
  RECORD_FLAG,
] as const;

type TargetScopedFlag = (typeof TARGET_SCOPED_FLAGS)[number];

/** The optional flags each target READS. One table, so a flag cannot be read by one and ignored. */
const TARGET_FLAGS: ReadonlyMap<BuildTarget, readonly TargetScopedFlag[]> = new Map([
  ['docker', ['tag', 'preflight', RECORD_FLAG]],
  ['binary', ['out', 'platform', 'preflight']],
  ['static', ['out', 'preflight', 'capture']],
  // The boot reads ONE place, and the image holds no devDependencies to run a gate with.
  ['prebuilt', []],
]);

/** Why a target takes no `--<flag>`, in the words its refusal prints. */
const UNREAD_BECAUSE: Readonly<Record<TargetScopedFlag, string>> = {
  tag: 'only the docker target tags an image',
  out: 'the docker target writes an image, not a path',
  platform: 'only the binary target compiles an executable for a platform',
  preflight: 'the prebuilt target runs no gate: `x verify` ran before `docker build` was called',
  capture: 'only the static target photographs social cards',
  [RECORD_FLAG]: 'only an image is without the history its pages are dated by',
};

/**
 * A flag the chosen target never reads is refused before the gate runs. Accepted and dropped, it
 * printed a green build: `--out dist` on `docker` and `--tag` on `binary` read as if they landed.
 */
export function refuseUnreadFlags(args: ParsedArgs, target: BuildTarget): void {
  const reads = (flag: TargetScopedFlag) => TARGET_FLAGS.get(target)?.includes(flag) === true;
  // First where the target takes it: the target's own refusal has a fix that builds an image.
  if (recordsLastmod(args) && reads(RECORD_FLAG)) refuseBesideRecord(args);
  for (const flag of TARGET_SCOPED_FLAGS) {
    if (!args.flags.has(flag) || reads(flag)) continue;
    throw new BadFlagError({
      flag,
      command: 'build',
      reason:
        target === 'prebuilt' && flag !== 'preflight'
          ? `the prebuilt target writes ${PREBUILT_DIR}, the one place a container boots from, and takes no --${flag}`
          : `--target ${target} never reads it: ${UNREAD_BECAUSE[flag]}`,
      fix: `x build --target ${quoteArg(target)}`,
    });
  }
}

/** `--record-lastmod` writes one file, so it reads no flag of a build. */
function refuseBesideRecord(args: ParsedArgs): void {
  for (const flag of TARGET_SCOPED_FLAGS) {
    if (flag === RECORD_FLAG || !args.flags.has(flag)) continue;
    throw new BadFlagError({
      flag,
      command: 'build',
      reason: `--${RECORD_FLAG} writes ${LASTMOD_RECORD} and builds nothing, so it never reads --${flag}`,
      fix: 'x build --record-lastmod',
    });
  }
}
