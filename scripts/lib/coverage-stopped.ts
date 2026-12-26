// What a unit stopped at its deadline had printed, kept where `x verify` keeps a stopped step's: the
// finding names the last lines, and the file that never came back is often further up. CI uploads the
// folder of a red `packages` job.

import { keepStoppedOutput } from '../../packages/cli/src/verify-stalled-output';

/** Words for the finding's cause: where the output is, or why it is nowhere. Empty: nothing printed. */
export async function keptWords(input: {
  readonly root: string;
  readonly name: string;
  readonly command: readonly string[];
  readonly output: string;
  readonly timeoutMs: number;
}): Promise<string> {
  const kept = await keepStoppedOutput({
    root: input.root,
    // The folder's file names hold no `#` and no `/`: `cli#1/4` is `coverage-cli-1-4`.
    step: `coverage-${input.name.replace(/[#/]/g, '-')}`,
    runId: crypto.randomUUID().slice(0, 8),
    runs: [
      {
        command: input.command,
        ended: `stopped after ${String(input.timeoutMs)} ms`,
        text: input.output,
      },
    ],
  });
  if (kept === undefined) return '';
  return 'path' in kept
    ? `; ${kept.clipped === true ? 'the start and the end of what' : 'everything'} it printed: ${kept.path}`
    : `; what it printed could not be kept: ${kept.notKept}`;
}
