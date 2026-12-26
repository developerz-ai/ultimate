// What bun 1.5.0 prints of a run, as the tests of `verify-stalled-files.ts` write it down, and how they
// read the outcomes back.

import type { FileOutcome, TestRunOutput } from './verify-stalled-files';

/** `path status[/verdict]`, one a line: what a table of outcomes reads like. */
export const said = (files: readonly FileOutcome[]): readonly string[] =>
  files.map(({ path, status, verdict }) =>
    verdict === undefined ? `${path} ${status}` : `${path} ${status}/${verdict}`,
  );

export const serial = (files: readonly string[], text: string, stopped = true): TestRunOutput => ({
  command: ['bun', 'test', '--timeout=60000', ...files.map((file) => `./${file}`)],
  text,
  stopped,
});

export const parallel = (
  files: readonly string[],
  text: string,
  gateStops: readonly string[] = [],
  width = 2,
): TestRunOutput => ({
  command: ['bun', 'test', `--parallel=${String(width)}`, '--update-timings', ...files],
  text,
  stopped: true,
  gateStops,
});

export const stop = (file: string): string => `\n${file}:\n✗ ${file} (worker crashed: SIGKILL)`;
export const pass = (file: string): string => `\n${file}:\n(pass) one [0.04ms]`;

export const ABCD = ['a.test.ts', 'b.test.ts', 'c.test.ts', 'd.test.ts'];
