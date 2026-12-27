// Everything a stopped step printed, kept in a file under `.x/`: the finding shows the last 4,000
// characters, and the verdicts above them were printed too. One file has a bounded size, only the
// newest few stay, and only its owner may read it: rows and responses are in it, not credentials alone.

// why: Bun.write takes no mode and writes over what is there.
import { mkdir, writeFile } from 'node:fs/promises';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { evictCacheFiles, renderThrowable } from '@ultimat3/core';
import { knowSecretsOf, redactedArgv, redactedOutput, withoutGap } from './verify-stalled-redact';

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
export type KeptOutput =
  /** `clipped`: it was larger than one file holds, and the middle of it is not there. */
  { readonly path: string; readonly clipped?: true } | { readonly notKept: string };

/** `text` within `chars`: its start and its end, whole lines, and between them how much went. */
export function clipMiddle(text: string, chars: number): string {
  if (text.length <= chars) return text;
  const half = Math.floor(chars / 2);
  // Whole lines only: half of one reads as something the step never printed.
  const head = text.slice(0, text.lastIndexOf('\n', half) + 1);
  const from = text.indexOf('\n', text.length - half);
  const tail = from < 0 ? '' : text.slice(from + 1);
  const left = text.length - head.length - tail.length;
  return `${head}[… ${String(left)} characters left out: this file holds the first and the last of ${String(text.length)} …]\n${tail}`;
}

interface Kept {
  readonly root: string;
  readonly step: string;
  /** The run's id: two gates in one checkout write two files. */
  readonly runId: string;
  readonly runs: readonly PrintedRun[];
}

/**
 * For a caller with raw output of its own (the coverage gate): cut of credentials, then written. No
 * guard started its commands, so what they were started with is known from here on, all of it first.
 */
export function keepStoppedOutput(input: Kept): Promise<KeptOutput | undefined> {
  for (const { command } of input.runs) knowSecretsOf(undefined, command);
  return writeStoppedOutput({
    ...input,
    runs: input.runs.map((run) => ({ ...run, text: redactedOutput(run.command, run.text) })),
  });
}

/**
 * Writes it, and removes the oldest of the others. Each `text` is cut of credentials already.
 * `undefined` when no child printed anything. A disk that refuses is said in the finding and does not
 * change the verdict: the step is red already.
 */
export async function writeStoppedOutput(input: Kept): Promise<KeptOutput | undefined> {
  if (input.runs.every((run) => run.text.trim() === '')) return undefined;
  const text = input.runs
    .map(
      (run) =>
        `$ ${redactedArgv(run.command)}   # ${run.ended}\n${withoutGap(run.text).trimEnd()}\n`,
    )
    .join('\n');
  const name = `${input.step}-${input.runId}.log`;
  const dir = join(input.root, STOPPED_OUTPUT_DIR);
  try {
    await mkdir(dir, { recursive: true });
    // Created here or refused: a file or a link of that name keeps its own mode, and its own reader.
    await writeFile(join(dir, name), clipMiddle(text, STOPPED_OUTPUT_CHARS), {
      flag: 'wx',
      mode: 0o600,
    });
  } catch (error) {
    return { notKept: renderThrowable(error) };
  }
  await evictCacheFiles({
    dir,
    current: name,
    keepPrevious: STOPPED_OUTPUT_KEPT - 1,
    matches: (one) => NAME.test(one),
  });
  const path = `${STOPPED_OUTPUT_DIR}/${name}`;
  return text.length > STOPPED_OUTPUT_CHARS ? { path, clipped: true } : { path };
}
