#!/usr/bin/env bun

// `x test` as a flake-hunt round runs it, with a JUnit report of every `bun test` it starts, each in
// a file of its own. A suite is many processes one after another, and a `--reporter-outfile` handed
// through `x test` is one path that each of them writes over; here every process gets the next one.
//
//   bun run scripts/flake-hunt-x-test.ts <dir for the reports> test unit --json -- --randomize

// why: Bun ships no path-join primitive; the reports stand in the directory the round made.
import { join } from 'node:path';
import { dispatch } from '../packages/cli/src/dispatch';
import { exec, type Runner } from '../packages/cli/src/exec';
import { writeErrorLine, writeLine } from '../packages/cli/src/write-line';

/** `inner`, with each `bun test` told to write `<dir>/<n>.xml`; every other command as it came. */
export function reporting(dir: string, inner: Runner): Runner {
  let processes = 0;
  return (command, options) => {
    const [bun, verb, ...rest] = command;
    if (bun !== 'bun' || verb !== 'test') return inner(command, options);
    processes += 1;
    const report = `--reporter-outfile=${join(dir, `${String(processes)}.xml`)}`;
    return inner(
      [bun, verb, '--reporter=junit', '--reporter-junit-suites=flat', report, ...rest],
      options,
    );
  };
}

if (import.meta.main) {
  const [dir = '', ...argv] = Bun.argv.slice(2);
  process.exit(
    await dispatch({
      argv,
      cwd: process.cwd(),
      env: Bun.env,
      bunVersion: Bun.version,
      runner: reporting(dir, exec),
      write: writeLine,
      writeError: writeErrorLine,
    }),
  );
}
