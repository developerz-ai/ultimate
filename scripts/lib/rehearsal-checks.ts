// What a clone is asked before the hop and again after it, by the CLI it has installed at the time:
// the gate's steps that need no service and no browser, `x doctor`, and the bytes its build
// weighed. Never a server, and never a step that runs the app's own handlers.

// why: Bun has no synchronous existence check or remove; a stale stats file is removed before a build.
import { existsSync, rmSync } from 'node:fs';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { MANIFEST_FILE } from '../../packages/cli/src/app-root';
import { BUILD_STATS_FILE } from '../../packages/cli/src/budgets';
import { LOCAL_CLI_BIN } from '../../packages/cli/src/local-cli';
import { repoScripts } from '../../packages/cli/src/upgrade-gate';
import { isJsonObject } from '../../packages/core/src/json-object';
import { commandDocument } from '../upgrade-fixtures-verdict';
import type { Env } from './rehearsal-clone';
import type { Measured, StepVerdict } from './rehearsal-compare';
import { DETAIL } from './rehearsal-compare';
import { run } from './run';

/** A gate's static steps and its unit suite, on a loaded machine: longer than any install. */
const CHECK_TIMEOUT_MS = 1_800_000;

/**
 * Asked of every app beside its static steps: `typecheck` shares its CI runner with the browser
 * suite and `unit` its own with the database ones, and neither needs what it stands beside.
 */
const BESIDE = ['typecheck', 'unit'];
/** Steps a runner with no service can hold, left out: both run the app — its handlers, its model. */
const RUNS_THE_APP = ['exercise', 'eval'];
/** For an installed CLI that answers no plan: steps every release since `--only` has. */
const OLDEST = ['typecheck', 'lint', 'boundaries', 'filesize', 'errors', 'unit', 'manifest'];

type Rec = Readonly<Record<string, unknown>>;
const records = (value: unknown): readonly Rec[] =>
  Array.isArray(value) ? value.filter(isJsonObject) : [];
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/**
 * The environment a check runs in: every HTTP request through a proxy nobody listens on, loopback
 * excepted. Not a sandbox — a raw socket is not stopped, and what keeps one harmless is that `env`
 * holds no credential and no database URL: `strangerChild` builds it from an allowlist, for the hop's
 * children too. An install needs the registry and runs outside the proxy.
 */
export const sealed = (env: Env): Env => {
  const proxy = 'http://127.0.0.1:9';
  const local = 'localhost,127.0.0.1,::1';
  return {
    ...env,
    HTTP_PROXY: proxy,
    HTTPS_PROXY: proxy,
    http_proxy: proxy,
    https_proxy: proxy,
    NO_PROXY: local,
    no_proxy: local,
  };
};

/** The steps to ask for, off the installed CLI's own `x verify plan`: a step it lacks is refused. */
export function stepsOf(plan: unknown): readonly string[] {
  const data = isJsonObject(plan) && isJsonObject(plan['data']) ? plan['data'] : {};
  const matrix = isJsonObject(data['matrix']) ? data['matrix'] : {};
  const parts = records(matrix['include']);
  if (parts.length === 0) return OLDEST;
  const all = parts.flatMap((part) => text(part['only']).split(','));
  const alone = parts
    .filter((part) => part['needs'] === 'none')
    .flatMap((part) => text(part['only']).split(','));
  return [...new Set([...BESIDE.filter((name) => all.includes(name)), ...alone])].filter(
    (name) => name !== '' && !RUNS_THE_APP.includes(name),
  );
}

const ERROR_LINE = /\berror\b|✗|\bX_[A-Z]/i;
/** A failed test, or a file whose worker died under it: bun names no test for that one. */
const FAILED_TEST = /^(?:\(fail\) |✗ .+ \(worker crashed)/;
/** A file that threw outside any test, as one that no longer loads does: bun names no test for it. */
const UNHANDLED = /^# Unhandled error/;

const linesOf = (output: string): readonly string[] =>
  Bun.stripANSI(output)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');

/**
 * `bun test`'s failures, each with the error printed above it, and what a file threw outside any
 * test. The name alone is what two runs are compared by (`steadyLine` stops at the arrow): the same
 * test may fail with another value in it.
 */
const failedTests = (lines: readonly string[]): readonly string[] => {
  // By the line itself: bun repeats every failure, duration and all, under its closing summary.
  const failed = new Map<string, string>();
  let error = '';
  let unhandled = false;
  for (const line of lines) {
    if (UNHANDLED.test(line)) unhandled = true;
    else if (unhandled && /^[\w$]*error\b[^:]*: /i.test(line)) {
      failed.set(line, line);
      unhandled = false;
      continue;
    }
    if (line.startsWith('error:')) error = line;
    if (/^\((?:pass|skip|todo)\) /.test(line)) error = '';
    if (!FAILED_TEST.test(line)) continue;
    if (!failed.has(line)) failed.set(line, error === '' ? line : `${line}${DETAIL}${error}`);
    error = '';
  }
  return [...failed.values()];
};

/**
 * A log's failures: the tests it names, else its error lines, else its last ten: a red always says
 * something, and a passing test that logs an error is not one of the things it says.
 */
export function errorLines(output: string): readonly string[] {
  const lines = linesOf(output);
  const failed = failedTests(lines);
  if (failed.length > 0) return failed;
  const errors = lines.filter((line) => ERROR_LINE.test(line));
  return errors.length > 0 ? errors : lines.slice(-10);
}

/** Counts a suite's failures and names the first few files, in whichever order they finished. */
const TALLY = 'X_TEST_FAILED';

const findingLine = (finding: Rec): string => {
  const at = text(finding['at']);
  return `${text(finding['code'])}${at === '' ? '' : ` (${at})`}: ${text(finding['cause'])}`;
};

/** `x verify --json`'s document as verdicts; undefined when the CLI printed none. */
export function readSteps(output: string): readonly StepVerdict[] | undefined {
  const document = commandDocument(output, 'verify');
  if (document === undefined) return undefined;
  const steps = records(document['steps']);
  if (steps.length === 0) return undefined;
  return steps.map((step) => {
    const ok = step['ok'] === true;
    const printed = linesOf(text(step['output']));
    const failed = failedTests(printed);
    const found = records(step['findings'])
      .filter((one) => failed.length === 0 || text(one['code']) !== TALLY)
      .flatMap((one) => findingLine(one).split('\n'));
    // A finding may only say THAT the compiler failed, and the output says where. A suite's output is
    // not read so: a passing test logs errors too.
    const said = failed.length > 0 ? failed : printed.filter((line) => ERROR_LINE.test(line));
    const lines = failed.length > 0 ? [...said, ...found] : [...found, ...said];
    return { name: text(step['name']), ok, lines: ok ? [] : [...new Set(lines)] };
  });
}

/** One side of a rehearsal: where the clone is, whether it is an app, and what its children run in. */
export interface Subject {
  readonly root: string;
  /** False for a repository that depends on the packages and holds no `app.config.ts`. */
  readonly app: boolean;
  readonly env: Env;
}

const cli = (subject: Subject, args: readonly string[]) =>
  run([process.execPath, join(subject.root, LOCAL_CLI_BIN), ...args], {
    cwd: subject.root,
    env: sealed(subject.env),
    timeoutMs: CHECK_TIMEOUT_MS,
  });

/** What the gate is called when it printed no document: no step's name, so it answers for none. */
export const NO_VERDICT = 'x verify';

/** The checks, or only those `named`: an app's gate steps, a repository's own two scripts. */
export async function runChecks(
  subject: Subject,
  named?: readonly string[],
): Promise<readonly StepVerdict[]> {
  if (!subject.app) {
    const manifest = await Bun.file(join(subject.root, 'package.json')).text();
    const verdicts: StepVerdict[] = [];
    for (const name of named ?? repoScripts(manifest)) {
      const result = await run([process.execPath, 'run', name], {
        cwd: subject.root,
        env: sealed(subject.env),
        timeoutMs: CHECK_TIMEOUT_MS,
      });
      verdicts.push({ name, ok: result.ok, lines: result.ok ? [] : errorLines(result.output) });
    }
    return verdicts;
  }
  const plan = named === undefined ? await cli(subject, ['verify', 'plan', '--json']) : undefined;
  const steps = named ?? stepsOf(commandDocument(plan?.output ?? '', 'verify plan'));
  // Built again by each side's own `budgets` step, never read off the other side's build.
  if (steps.includes('budgets')) rmSync(join(subject.root, BUILD_STATS_FILE), { force: true });
  const ran = await cli(subject, ['verify', '--only', steps.join(','), '--json']);
  return readSteps(ran.output) ?? [{ name: NO_VERDICT, ok: false, lines: errorLines(ran.output) }];
}

/** `x doctor --json`'s findings and warnings, one line each; none outside an app. */
export async function runDoctor(subject: Subject): Promise<readonly string[]> {
  if (!subject.app) return [];
  const document = commandDocument((await cli(subject, ['doctor', '--json'])).output, 'doctor');
  const data = isJsonObject(document?.['data']) ? document['data'] : {};
  return [...records(document?.['findings']), ...records(data['warnings'])].map(findingLine);
}

const jsonAt = async (path: string): Promise<unknown> =>
  existsSync(path) ? Bun.file(path).json() : undefined;

/** The bytes the `budgets` step's build left, and the budgets the manifest declares. */
export async function readBytes(root: string): Promise<Measured> {
  const stats = await jsonAt(join(root, BUILD_STATS_FILE));
  const manifest = await jsonAt(join(root, MANIFEST_FILE));
  const bytes = new Map<string, number>();
  for (const row of records(isJsonObject(stats) ? stats['routes'] : undefined)) {
    if (typeof row['jsBytes'] === 'number') bytes.set(text(row['path']), row['jsBytes']);
  }
  const budgets = new Map<string, string>();
  for (const route of records(isJsonObject(manifest) ? manifest['routes'] : undefined)) {
    const js = isJsonObject(route['budget']) ? text(route['budget']['js']) : '';
    if (js !== '') budgets.set(text(route['url']), js);
  }
  return { bytes, budgets };
}
