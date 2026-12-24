// What a green `bun test` passes over without a word: a file focused with `.only`, whose other tests
// did not run and are counted nowhere, and a file that registers no test. Red, naming the files; a
// file that registered none because it skipped itself (`test-skipped-whole.ts`) is a warning.

// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { errorDocsUrl, maskLiterals, stripComments } from '@ultimat3/core';
import { plainBunOutput } from './bun-output';
import { execOutput } from './exec';
import { msg } from './messages';
import type { Finding } from './output';
import { quoteArg } from './shell-quote';
import type { TestProcess } from './test-finished';
import { skipsItselfWhole } from './test-skipped-whole';
import { fileSections, normalPath } from './test-verdict';

const SHOWN = 5;

/** `files` in a line, the rest counted past the first few. */
export const listed = (files: readonly string[]): string =>
  files.length > SHOWN
    ? `${files.slice(0, SHOWN).join(', ')} (+${String(files.length - SHOWN)} more)`
    : files.join(', ');

/** `test.only(`, `describe.concurrent.only(`, `liveTest.only.each(`: never `store.only(`. */
const FOCUSED =
  /(?<![\w$.])(?:test|it|describe|[A-Za-z]\w*Test)(?:\.[A-Za-z]\w*)*\.only\s*(?:\(|\.each\b)/;
/** One test's own line, whatever became of it. */
const TEST_LINE = /^\((?:pass|fail|skip|todo)\) /;

/** Whether a test file's code, never a comment or a string in it, focuses a test. */
export const isFocused = (source: string): boolean =>
  source.includes('.only') && FOCUSED.test(maskLiterals(stripComments(source)));

/** Bun's closing line, and the tests it counted. `-t` matching none prints another line instead. */
const CLOSING = /^Ran (\d+) tests? across /gm;
const ranNone = (output: string): boolean =>
  [...plainBunOutput(output).matchAll(CLOSING)].at(-1)?.[1] === '0';

/**
 * The files of one finished process that registered no test. A plain run prints such a file's
 * header over nothing; `--parallel` prints no header for it. Output naming none of the files (a
 * `--reporter=dots` run) says nothing about any of them, unless bun closes on no test at all.
 */
export function emptyFiles(run: TestProcess): readonly string[] {
  const output = execOutput(run.result);
  const sections = fileSections(output, run.files);
  if (sections.size === 0 && !ranNone(output)) return [];
  const spoke = (file: string): boolean =>
    sections.get(file)?.some((line) => TEST_LINE.test(line)) === true;
  return [...new Set(run.files.map(normalPath))].filter((file) => !spoke(file)).sort();
}

/** The part of a catalog line before its fix. */
const causeOf = (line: string): string => line.split(' — fix: ')[0] ?? line;

export interface Silence {
  readonly findings: readonly Finding[];
  readonly warnings: readonly string[];
  /** How many files skipped whole: a `skipCeiling` counts what bun did not. */
  readonly skippedWhole: number;
}

/** One finding for the focused files, one for the empty ones, a line for those that skipped whole. */
export async function judgeSilence(
  root: string,
  processes: readonly TestProcess[],
): Promise<Silence> {
  const files = [...new Set(processes.flatMap((run) => run.files.map(normalPath)))].sort();
  const unregistered = new Set(processes.flatMap(emptyFiles));
  const focused: string[] = [];
  const empty: string[] = [];
  const skipped: string[] = [];
  for (const file of files) {
    const source = await Bun.file(join(root, file))
      .text()
      .catch(() => '');
    if (isFocused(source)) focused.push(file);
    if (unregistered.has(file)) (skipsItselfWhole(source) ? skipped : empty).push(file);
  }
  const findings = [
    ...(focused.length === 0
      ? []
      : [
          {
            code: 'X_TEST_FAILED',
            cause: causeOf(msg('cli.test.focused', { files: listed(focused) })),
            fix: `grep -nF '.only' ${quoteArg(focused)}   # delete each, then: x test --filter ${quoteArg(focused.join(','))}`,
            docs: errorDocsUrl('X_TEST_FAILED'),
          },
        ]),
    ...(empty.length === 0
      ? []
      : [
          {
            code: 'X_TEST_FAILED',
            cause: causeOf(msg('cli.test.noneRegistered', { files: listed(empty) })),
            fix: `git rm ${quoteArg(empty)}   # or write the test each was for`,
            docs: errorDocsUrl('X_TEST_FAILED'),
          },
        ]),
  ];
  const warnings =
    skipped.length === 0
      ? []
      : [
          msg('cli.test.skippedWhole', {
            files: listed(skipped),
            filter: quoteArg(skipped.join(',')),
          }),
        ];
  return { findings, warnings, skippedWhole: skipped.length };
}
