// A round's tests read out of the JUnit reports its `bun test` processes left: who failed and what
// each of them said, and who passed. A pass is only ever what a report says ran and passed; a test
// that was skipped, renamed or lost with its process is in neither list.

// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import type { FailedTest } from './flake-hunt-parse';
import { issueFailure, issueNames } from './lib/issue-text';
import { type JUnitCase, junitCases } from './lib/junit-report';

/** One file's tests that ran and passed. */
export interface PassedFile {
  readonly file: string;
  readonly tests: readonly string[];
}

export interface RoundReports {
  readonly failures: readonly FailedTest[];
  readonly passed: readonly PassedFile[];
  /** Whether a report says how `test` of `file` ended, whichever way. */
  readonly tells: (file: string, test: string) => boolean;
}

/** The first line, as the console's `(fail)` line has it: an issue's title is one line. */
const nameOf = ({ name }: JUnitCase): string => (name.split('\n')[0] ?? '').trimEnd();
/** Whether that line is all of it. A pass under a title that says less may be another test's. */
const isWhole = (one: JUnitCase): boolean => nameOf(one) === one.name.trimEnd();
const keyOf = (file: string, test: string): string => `${file}\n${test}`;

/** Every report in `dir`. One that cannot be read says nothing: its tests neither failed nor passed. */
export async function readReports(dir: string): Promise<RoundReports> {
  const cases: JUnitCase[] = [];
  for (const path of [...new Bun.Glob('*.xml').scanSync(dir)].sort())
    cases.push(...(junitCases(await Bun.file(join(dir, path)).text()) ?? []));
  const shown = issueNames(cases.flatMap(({ file = '', name }) => [file, name]));
  const failures: FailedTest[] = [];
  /** By file and name, for two tests of one name are one title: it passed when each of them did. */
  const ended = new Map<string, { file: string; test: string; passed: boolean }>();
  for (const one of cases) {
    if (one.file === undefined) continue;
    const [file, test] = [shown(one.file), shown(nameOf(one))];
    if (one.outcome === 'failed') failures.push(issueFailure(file, test, one.text));
    const key = keyOf(file, test);
    const passed = one.outcome === 'passed' && isWhole(one) && ended.get(key)?.passed !== false;
    ended.set(key, { file, test, passed });
  }
  const byFile = new Map<string, string[]>();
  for (const { file, test, passed } of ended.values()) {
    if (!passed) continue;
    const tests = byFile.get(file);
    if (tests === undefined) byFile.set(file, [test]);
    else tests.push(test);
  }
  return {
    failures,
    passed: [...byFile].map(([file, tests]) => ({ file, tests })),
    tells: (file, test) => ended.has(keyOf(file, test)),
  };
}
