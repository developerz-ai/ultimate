// The tests a file holds, asked of Bun: a filter no name matches loads the file and lists each test in
// the JUnit report, and runs no test and no hook. A name read out of the source alone would call every
// templated one (`and without the queue ${file} is red`) deleted.

import { mkdtemp, rm } from 'node:fs/promises'; // why: Bun has no mkdtemp, and no rm of a directory.
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { issueFailures } from './lib/issue-text';
import type { RunResult } from './lib/run';
import { run } from './lib/run';

/** Loading one test file of this repository takes a second or two; this is one that hangs. */
const LOAD_TIMEOUT_MS = 60_000;
/** `^` after a character: no name matches it. */
const NO_TEST = 'x^';

export type BunTest = (args: readonly string[], cwd: string) => Promise<RunResult>;

/**
 * A test file is code: it is loaded without the token this script may hold, which it has no use for.
 */
const bunTest: BunTest = (args, cwd) =>
  run(['bun', 'test', ...args], {
    cwd,
    timeoutMs: LOAD_TIMEOUT_MS,
    env: { ...Bun.env, GH_TOKEN: undefined, GITHUB_TOKEN: undefined },
  });

const ENTITIES: ReadonlyMap<string, string> = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
]);
const unescaped = (text: string): string =>
  text.replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi, (whole, decimal, hex, name) => {
    if (decimal !== undefined) return String.fromCodePoint(Number(decimal));
    if (hex !== undefined) return String.fromCodePoint(Number.parseInt(hex, 16));
    return ENTITIES.get(name) ?? whole;
  });

/**
 * The names in a `--reporter-junit-suites=flat` report. Undefined for one that says a load failed, and
 * for one cut short: it opens with `failures="0"`, and each name after the cut would read as deleted.
 */
export function namesIn(report: string): readonly string[] | undefined {
  const head = /<testsuites [^>]*>/.exec(report)?.[0] ?? '';
  const held = /\btests="(\d+)"/.exec(head)?.[1];
  if (!/\bfailures="0"/.test(head) || !/<\/testsuites>\s*$/.test(report)) return undefined;
  const names = [...report.matchAll(/<testcase name="([^"]*)"/g)].map(([, name = '']) => name);
  return held === String(names.length) ? names.map(unescaped) : undefined;
}

/** `names` as the hunt files them: read back out of the lines Bun would fail them with, and redacted. */
const asFiled = (file: string, names: readonly string[]): readonly string[] =>
  issueFailures([`${file}:`, ...names.map((name) => `(fail) ${name}`)].join('\n')).map(
    (one) => one.test,
  );

/**
 * Each test `file` registers, by the name the hunt puts in a title.
 * Undefined when the file did not load to its end: what it did not say is no proof of a deleted test.
 */
export async function registeredTests(
  file: string,
  root: string,
  bun: BunTest = bunTest,
): Promise<readonly string[] | undefined> {
  const dir = await mkdtemp(join(tmpdir(), 'flake-hunt-names-'));
  try {
    const report = join(dir, 'names.xml');
    const junit = ['--reporter=junit', '--reporter-junit-suites=flat'];
    const loaded = await bun(
      [`./${file}`, '-t', NO_TEST, ...junit, `--reporter-outfile=${report}`],
      root,
    );
    const written = Bun.file(report);
    if (loaded.timedOut || !(await written.exists())) return undefined;
    const names = namesIn(await written.text());
    return names === undefined ? undefined : asFiled(file, names);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
