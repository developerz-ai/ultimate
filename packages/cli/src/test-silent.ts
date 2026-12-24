// What a green `bun test` passes over without a word: a file focused with `.only`, whose other tests
// did not run and are counted nowhere, and a file that registers no test, told from one that skipped
// itself (`test-skipped-whole.ts`). Warnings that name them: a gate verdict getting stricter waits
// for a major (wiki/Stability.md).

// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { maskLiterals, stripComments } from '@ultimat3/core';
import { plainBunOutput } from './bun-output';
import { execOutput } from './exec';
import { msg } from './messages';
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

/** A line for the focused files, one for the empty ones, one for those that skipped whole. */
export async function silentWarnings(
  root: string,
  processes: readonly TestProcess[],
): Promise<readonly string[]> {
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
  return [
    ...(focused.length === 0 ? [] : [msg('cli.test.focused', { files: listed(focused) })]),
    ...(empty.length === 0 ? [] : [msg('cli.test.noneRegistered', { files: listed(empty) })]),
    ...(skipped.length === 0
      ? []
      : [
          msg('cli.test.skippedWhole', {
            files: listed(skipped),
            filter: quoteArg(skipped.join(',')),
          }),
        ]),
  ];
}
