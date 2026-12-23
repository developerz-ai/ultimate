// Whether the `bun test` processes that exited 0 got to their end. `process.exit(0)` in one test
// ends the process as a pass: no summary, and every test after it, in that file and in the rest of
// the process's files, never runs. Bun notices only under `--parallel=2` and up. Every file handed
// to a runner must report; one that did not is named, and the run is red.

// why: Bun has no synchronous existence check and no path-join primitive.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { testWarningsIn } from '@ultimat3/testing';
import type { ExecResult } from './exec';
import { execOutput } from './exec';
import { hasBunSummary } from './mcp-test-output';
import { msg } from './messages';
import type { Finding } from './output';
import { failureOf } from './test-failure';
import type { ReproduceOptions } from './test-reproduce';
import { listed, silentWarnings } from './test-silent';
import { fileSections, normalPath } from './test-verdict';

/** One spawned process, and the files it was handed. */
export interface TestProcess {
  readonly result: ExecResult;
  readonly files: readonly string[];
}

export interface FinishedVerdict {
  readonly findings: readonly Finding[];
  readonly warnings: readonly string[];
  /** The processes that did not finish, by position: whose output a red step shows. */
  readonly unfinished: ReadonlySet<number>;
}

/** Bun's last line, `Ran 4 tests across 3 files.`: how many it LOADED, one with no test included. */
const CLOSING = /^Ran \d+ tests? across (\d+) files?\./gm;
/** `-t` that matched nothing, let through by `--pass-with-no-tests`: a finished run all the same. */
const NONE_MATCHED = /^error: regex ".*" matched 0 tests\./m;
/** The process's files bun printed a header for, in the order it reached them. */
const reached = (output: string, files: readonly string[]): readonly string[] => [
  ...fileSections(output, files).keys(),
];

/** The app's own `[test] pathIgnorePatterns`: files it told bun never to load. */
async function ignoredPatterns(root: string): Promise<readonly Bun.Glob[]> {
  const file = Bun.file(join(root, 'bunfig.toml'));
  if (!(await file.exists())) return [];
  let config: unknown;
  try {
    config = Bun.TOML.parse(await file.text());
  } catch {
    return []; // Bun refuses to start on it, and says so itself.
  }
  const listedPatterns: unknown = Reflect.get(
    Object(Reflect.get(Object(config), 'test')),
    'pathIgnorePatterns',
  );
  const patterns = Array.isArray(listedPatterns) ? listedPatterns : [listedPatterns];
  return patterns.flatMap((one) => (typeof one === 'string' ? [new Bun.Glob(one)] : []));
}

/** A process that ended with no summary: where it stopped, and what it never got to. */
function leftEarly(run: TestProcess, plan: ReproduceOptions): Finding {
  const files = [...new Set(run.files.map(normalPath))].sort();
  const seen = reached(execOutput(run.result), files);
  const stopped = seen.at(-1);
  const never = files.filter((file) => !seen.includes(file));
  const where =
    stopped === undefined
      ? `it stopped in one of: ${listed(files)}`
      : `it stopped in ${stopped}, and the rest of that file${never.length === 0 ? ' never ran' : ` and every file after it never ran: ${listed(never)}`}`;
  const { fix, ...failure } = failureOf(
    run.result.code,
    files.length,
    plan,
    stopped === undefined ? [] : [stopped],
  );
  return {
    ...failure,
    cause: `${plan.type ?? 'test'} run exited 0 before it finished (bun printed no summary): ${where}. A process.exit() in a test, or in code it calls, ends the run as if it had passed`,
    fix: `${fix}   # the last test it prints is the one before the exit`,
  };
}

/**
 * Judge every process that exited 0: one with no summary left early, and one that loaded fewer
 * files than it was handed lost some. A file the app's own `bunfig.toml` keeps from bun is the
 * app's choice, so it is a warning; a red process already has its finding.
 */
export async function judgeFinished(input: {
  readonly root: string;
  readonly processes: readonly TestProcess[];
  readonly plan: ReproduceOptions;
}): Promise<FinishedVerdict> {
  const findings: Finding[] = [];
  const warnings: string[] = [];
  const unfinished = new Set<number>();
  /** What the app told bun to skip: it has its own line, and holds tests all the same. */
  const skipped = new Set<string>();
  for (const [index, run] of input.processes.entries()) {
    if (!run.result.ok || run.files.length === 0) continue;
    const output = execOutput(run.result);
    if (!hasBunSummary(output) && !NONE_MATCHED.test(output)) {
      findings.push(leftEarly(run, input.plan));
      unfinished.add(index);
      continue;
    }
    const loaded = [...output.matchAll(CLOSING)].at(-1)?.[1];
    const files = [...new Set(run.files.map(normalPath))].sort();
    if (loaded === undefined || Number(loaded) >= files.length) continue;
    const patterns = await ignoredPatterns(input.root);
    const ignored = files.filter((file) => patterns.some((glob) => glob.match(file)));
    for (const file of ignored) skipped.add(file);
    if (ignored.length > 0) {
      warnings.push(msg('cli.test.bunfigIgnored', { files: listed(ignored) }));
    }
    if (Number(loaded) + ignored.length >= files.length) continue;
    const rest = files.filter((file) => !ignored.includes(file));
    const gone = rest.filter((file) => !existsSync(join(input.root, file)));
    const seen = reached(output, rest);
    const lost = gone.length > 0 ? gone : rest.filter((file) => !seen.includes(file));
    findings.push({
      ...failureOf(0, files.length, input.plan),
      cause: `${input.plan.type ?? 'test'} run exited 0 and bun loaded ${loaded} of the ${String(files.length)} file(s) it was handed; never ran: ${listed(lost)}`,
    });
    unfinished.add(index);
  }
  const done = input.processes
    .filter((run, index) => run.result.ok && !unfinished.has(index))
    .map((run) => ({ ...run, files: run.files.filter((file) => !skipped.has(normalPath(file))) }));
  warnings.push(...(await silentWarnings(input.root, done)));
  // What the kit said while the tests ran, from a red process too: a leaked mock is one either way.
  warnings.push(...input.processes.flatMap((run) => testWarningsIn(execOutput(run.result))));
  return { findings, warnings: [...new Set(warnings)], unfinished };
}
