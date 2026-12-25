// Which processes belong to a gate: the tag every process a step starts carries in its environment,
// and the match against the process table. Apart from `verify-deadline.ts` because the watcher that
// outlives a killed gate (`verify-orphans.ts`) loads this and the listing, and nothing else.

import type { ProcessEnviron } from './process-listing';

/** Carried by every process a step starts, and inherited by everything those start in turn. */
export const STEP_TAG_ENV = 'ULTIMATE_VERIFY_STEP';

/** The pids whose environment holds, as one word of `STEP_TAG_ENV`'s value, a word `is` accepts. */
function pidsWith(
  processes: readonly ProcessEnviron[],
  is: (word: string) => boolean,
): readonly number[] {
  const marker = `${STEP_TAG_ENV}=`;
  const pids: number[] = [];
  for (const one of processes) {
    for (const pair of one.environ.split('\0')) {
      const at = pair.indexOf(marker);
      if (at < 0) continue;
      // From `ps`, the pair is one line of space-separated pairs: the value runs to the next
      // ` NAME=`, and a tag never holds `=`.
      const value = pair.slice(at + marker.length).split(/ (?=[A-Za-z_][A-Za-z0-9_]*=)/)[0] ?? '';
      if (value.split(' ').some(is)) pids.push(one.pid);
    }
  }
  return pids;
}

/** The processes one step started: `tag` is its whole word, `<step>@<run>`. */
export const taggedPids = (processes: readonly ProcessEnviron[], tag: string): readonly number[] =>
  pidsWith(processes, (word) => word === tag);

/** The processes every step of one run started. */
export const runPids = (processes: readonly ProcessEnviron[], runId: string): readonly number[] =>
  pidsWith(processes, (word) => word.endsWith(`@${runId}`));
