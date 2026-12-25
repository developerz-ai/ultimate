// Everything a stopped step printed, kept in a file under `.x/`: the finding shows the last 4,000
// characters, and the verdicts above them were printed too. Credentials are cut as in the shown tail,
// one file has a bounded size, and only the newest few stay.

// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { evictCacheFiles, renderThrowable } from '@ultimat3/core';
import { redactedArgv, redactedOutput } from './verify-stalled-redact';

/** Under the step's root, in the state directory every app and this repository ignore in git. */
export const STOPPED_OUTPUT_DIR = '.x/verify-stopped';

/** The most characters of output one file holds; past it the middle is left out, never the end. */
export const STOPPED_OUTPUT_CHARS = 4_000_000;

/** How many of these files stay, the one just written included. */
export const STOPPED_OUTPUT_KEPT = 10;

const NAME = /^[a-z0-9-]+-[0-9a-f]{8}\.log$/;

/** One child of the step: what was started, how it ended in words, and what it printed. */
export interface PrintedRun {
  readonly command: readonly string[];
  readonly ended: string;
  readonly text: string;
}

/** Where the output is, relative to the step's root, or why it is not there. */
export type KeptOutput = { readonly path: string } | { readonly notKept: string };

/** `text` within `chars`: its start and its end, whole lines, and between them how much went. */
export function clipMiddle(text: string, chars: number): string {
  if (text.length <= chars) return text;
  const half = Math.floor(chars / 2);
  // Whole lines only: half of one could hold half of a credential, which no rule would know.
  const head = text.slice(0, text.lastIndexOf('\n', half) + 1);
  const from = text.indexOf('\n', text.length - half);
  const tail = from < 0 ? '' : text.slice(from + 1);
  const left = text.length - head.length - tail.length;
  return `${head}[… ${String(left)} characters left out: this file holds the first and the last of ${String(text.length)} …]\n${tail}`;
}

/**
 * Writes it, and removes the oldest of the others. `undefined` when no child printed anything. A disk
 * that refuses is said in the finding and does not change the verdict: the step is red already.
 */
export async function keepStoppedOutput(input: {
  readonly root: string;
  readonly step: string;
  /** The run's id: two gates in one checkout write two files. */
  readonly runId: string;
  readonly runs: readonly PrintedRun[];
}): Promise<KeptOutput | undefined> {
  if (input.runs.every((run) => run.text.trim() === '')) return undefined;
  const text = input.runs
    .map((run) => `$ ${redactedArgv(run.command)}   # ${run.ended}\n${run.text.trimEnd()}\n`)
    .join('\n');
  const name = `${input.step}-${input.runId}.log`;
  const dir = join(input.root, STOPPED_OUTPUT_DIR);
  try {
    const kept = redactedOutput(clipMiddle(text, STOPPED_OUTPUT_CHARS));
    await Bun.write(join(dir, name), kept);
  } catch (error) {
    return { notKept: renderThrowable(error) };
  }
  await evictCacheFiles({
    dir,
    current: name,
    keepPrevious: STOPPED_OUTPUT_KEPT - 1,
    matches: (one) => NAME.test(one),
  });
  return { path: `${STOPPED_OUTPUT_DIR}/${name}` };
}
