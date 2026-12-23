// What a finished `x test` run says beyond its exit code: which files failed, read out of bun's own
// per-file headers, and why a run in which every test skipped itself is not a pass. Split from
// `test-shards.ts`, which spends the files; this file only reads what came back.

import { errorDocsUrl } from '@ultimat3/core';
import type { TestService } from '@ultimat3/testing';
import { TEST_SERVICE_ENV, TEST_SERVICES_START } from '@ultimat3/testing';
import type { Finding } from './output';
import { quoteArg } from './shell-quote';
import { TEST_PORTS } from './templates/scaffold-test-services';

/** Bun prints `<path>:` before it loads a file, `(run #2)` after it under `--rerun-each`. */
const HEADER = /^(\S.*):(?: \(run #\d+\))?$/;
/**
 * What makes a file's section a failure: a failed test, an error outside any test, or the worker
 * that ran it gone (`✗ a.test.ts (worker crashed: exit code 0)`, a `process.exit()` in a test).
 */
const FAILED = /^\(fail\) |^# Unhandled error|^\s*✗ .+ \(worker crashed: /;

/** One spelling per file: POSIX, no `./`. */
export const normalPath = (path: string): string => path.split('\\').join('/').replace(/^\.\//, '');

/**
 * Bun's output cut at its per-file headers: the lines under each of the run's files, in the order
 * bun reached them. A header naming no file of the run is ignored, so a log line ending in `:` is
 * never a file.
 */
export function fileSections(
  output: string,
  files: readonly string[],
): ReadonlyMap<string, readonly string[]> {
  const known = new Set(files.map(normalPath));
  const sections = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of output.split('\n')) {
    const path = HEADER.exec(line.trimEnd())?.[1];
    if (path !== undefined && known.has(normalPath(path))) {
      current = sections.get(normalPath(path)) ?? [];
      sections.set(normalPath(path), current);
    } else current?.push(line);
  }
  return sections;
}

/** The run's files whose section holds a failure, in the order bun printed them. */
export const failingFiles = (output: string, files: readonly string[]): readonly string[] =>
  [...fileSections(output, files)].flatMap(([path, lines]) =>
    lines.some((line) => FAILED.test(line)) ? [path] : [],
  );

type Env = Readonly<Record<string, string | undefined>>;

/**
 * The services `TEST_SERVICES_START` starts in every app: those `x new`'s test stack runs a server
 * for. A service it ships none for (`smtp`) is one an app adds itself, so an unset variable for it
 * is never named here: every app would be told to start a server its compose file does not hold.
 */
export const STARTED_SERVICES: readonly TestService[] = (
  Object.keys(TEST_SERVICE_ENV) as TestService[]
).filter((service) => Object.hasOwn(TEST_PORTS, service));

const isUnset = (env: Env, service: TestService): boolean =>
  (env[TEST_SERVICE_ENV[service]]?.trim() ?? '') === '';

/**
 * A service the scaffold starts no server for, as `@ultimat3/testing`'s `serviceSkipReason` words
 * it: the start command alone would leave the test skipped, so it says what to add.
 */
const toAdd = (service: TestService): string => {
  const variable = TEST_SERVICE_ENV[service];
  return (
    `needs ${service} (${variable}) unset: start the server docker/docker-compose.test.yml defines ` +
    `for it and set ${variable} in docker/test-services.env — the stack \`x new\` writes defines ` +
    'none: add one first'
  );
};

const SHOWN_FILES = 3;
/** Points this shell at the env file alone: for a server the app adds itself, nothing to start. */
const LOAD_ENV = 'set -a && . docker/test-services.env && set +a';

/**
 * A run whose every test skipped itself executed nothing, and `bun test` still exits 0 over it —
 * so "passed" would be the one answer that is certainly wrong. `X_TEST_FAILED`: the type ran no
 * check. The cause names what the children lacked; the fix starts it, says what to add for a
 * service no scaffold starts, or shows each skip's condition when nothing known was missing.
 */
export function allSkippedFinding(input: {
  readonly type?: string;
  readonly skipped: number;
  readonly files: readonly string[];
  /** The environment the `bun test` children saw. */
  readonly env: Env;
  /** `reproduceWords`: the selection's words after `x`, every selector kept, quoted here. */
  readonly rerun: readonly string[];
  /**
   * The services the skipped files declare (`declaredNeeds`); undefined when that could not be
   * read, and then every service the scaffold starts is checked instead.
   */
  readonly declared?: readonly TestService[];
}): Finding {
  const missing = (input.declared ?? STARTED_SERVICES).filter((service) =>
    isUnset(input.env, service),
  );
  const started = missing.filter((service) => STARTED_SERVICES.includes(service));
  const added = missing.filter((service) => !STARTED_SERVICES.includes(service)).map(toAdd);
  const label = input.type ?? 'test';
  const variables = missing.map((service) => TEST_SERVICE_ENV[service]);
  const why =
    missing.length === 0
      ? 'each skip is its own condition in the file (a skipIf, a test.skip, a needs: whose service is unset)'
      : `the run's environment leaves ${variables.join(', ')} unset, and a test that needs that service skips without it`;
  const shown = input.files.slice(0, SHOWN_FILES).map(quoteArg).join(' ');
  // The reproduce line, whole (`input.rerun`): `--affected`, `--sample` and a passthrough decide
  // the selection, and a rebuilt `x test <type> --filter` reran a broader one.
  const fix =
    missing.length === 0
      ? `grep -nE 'skip|needs:' ${shown}   # set what each skip waits for, then: x ${quoteArg(input.rerun)}`
      : started.length > 0
        ? `${TEST_SERVICES_START} && x ${quoteArg(input.rerun)}   # this selection, now with the services${added.length > 0 ? `; ${added.join('; ')}` : ''}`
        : `${LOAD_ENV} && x ${quoteArg(input.rerun)}   # ${added.join('; ')}`;
  return {
    code: 'X_TEST_FAILED',
    cause: `${label} run executed 0 of ${input.skipped} test(s): every one skipped itself, so nothing was checked — ${why}`,
    fix,
    docs: errorDocsUrl('X_TEST_FAILED'),
  };
}
