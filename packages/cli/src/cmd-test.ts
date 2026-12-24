// `x test`'s command surface: the flags and the one positional it accepts, and the refusals that
// happen before a single process starts.
//
// Which files run is test-select.ts, how they are split and spawned is test-shards.ts — this file
// only turns argv into their inputs, so a parsing bug can never be read as a sharding one.
// `--affected` is the one narrowing decided here rather than there, because it is a fact about a
// git diff and not about a path: what the diff touches is `affected.ts` (workspaces) and, in an app
// root, `affected-tests.ts` (import closure); this file only maps that answer onto the paths
// discovery yields.

import { JOB_SIM_SEED_ENV, TEST_TYPES } from '@ultimat3/testing';
import type { AffectedScope } from './affected';
import { affectedScope, affectedScopeJson, DEFAULT_BASE, inScope } from './affected';
import type { AppNarrowing } from './affected-tests';
import { appTestScope, narrowToApp } from './affected-tests';
import { testSpec } from './cmd-test-spec';
import type { CliCommand, CommandContext } from './command';
import { ok } from './command';
import { BadFlagError } from './errors';
import { NoTestFilesError } from './errors-suite';
import type { Runner } from './exec';
import { readIntFlag } from './flag-number';
import { FREE_RUN_FILES } from './heavy-weights';
import { msg } from './messages';
import type { CommandResult, JsonValue } from './output';
import type { ParsedArgs } from './parse';
import { flagBool, flagString } from './parse';
import { quoteArg } from './shell-quote';
import type { TestFile } from './test-select';
import {
  discoverTests,
  filterPath,
  missingSelection,
  readFilters,
  readSample,
  readType,
  sampleFiles,
} from './test-select';
import { runShards } from './test-shards';
import { machineLease } from './test-slots';
import type { WorkerPlan } from './test-workers';
import { SERIAL_TYPES, WORKER_CEILING } from './test-workers';
import { readVerifyFloor } from './verify-floor';
import type { TestType } from './verify-tests';
import { suiteKey, suitePlan, suiteWorkerBytes } from './worker-peaks';

/**
 * `--workers`. `Number.parseInt` alone accepted `4abc` and `4.9` as four, while `cmd-verify.ts`'s
 * own comment claimed `x test --workers` refused the same values `x verify` does — so the two
 * commands disagreed about the same flag. One reader now answers for both.
 */
const readWorkers = (args: ParsedArgs): number | undefined =>
  readIntFlag(args, {
    name: 'workers',
    command: 'test',
    min: 1,
    // The ceiling the summary already claimed and the reader never enforced: `--workers 5000` was
    // accepted and the run clamps only to the file count, which is one Bun worker per test FILE,
    // each with the framework module graph and a cloned database.
    max: WORKER_CEILING,
    example: 'x test --workers 1',
  });

/**
 * `--seed`: the one `simulateJobs` seed to replay, the number an `X_JOB_SIM_INVARIANT` printed. A
 * seed is a uint32 (`seededRandom` reads `seed >>> 0`), so a larger one would replay another.
 */
const readSeed = (args: ParsedArgs): number | undefined =>
  readIntFlag(args, {
    name: 'seed',
    command: 'test',
    min: 0,
    max: 2 ** 32 - 1,
    example: 'x test job --seed 7',
  });

/**
 * The runner every `bun test` child is spawned through, with the seed in its environment: the
 * child's `simulateJobs` reads `ULTIMATE_JOB_SIM_SEED` and runs that seed alone.
 */
const seeded = (runner: Runner, seed: number | undefined): Runner =>
  seed === undefined
    ? runner
    : (command, options) =>
        runner(command, { ...options, env: { ...options.env, [JOB_SIM_SEED_ENV]: String(seed) } });

/**
 * One positional, and it is the type. `x test contract live` used to run `contract` and drop
 * `live` on the floor, so a caller reading "contract passed" believed two suites had run. A path
 * substring is what `--filter` is for, which is what the fix hands back.
 */
function readOnlyType(positionals: readonly string[], root: string): TestType | undefined {
  const [first, second] = positionals;
  if (second === undefined) return readType(first, root);
  const known: readonly string[] = TEST_TYPES;
  const type = first !== undefined && known.includes(first) ? first : TEST_TYPES[0];
  throw new BadFlagError({
    flag: 'type',
    command: 'test',
    reason: `takes at most one test type, got ${positionals.length}: ${positionals.join(' ')}`,
    fix: `x test ${quoteArg(type)} --filter ${quoteArg(filterPath(second, root))}`,
  });
}

/**
 * `--affected`, and the two flags that only mean something with it. The scope itself is
 * `affected.ts`'s — `x affected` reports exactly what this narrows to, or the two commands would
 * be two answers to one question and only one of them would be the one an agent trusts.
 */
async function readAffectedScope(ctx: CommandContext): Promise<AffectedScope | undefined> {
  if (flagBool(ctx.args, 'affected')) {
    return affectedScope({ runner: ctx.runner, cwd: ctx.cwd, args: ctx.args, command: 'test' });
  }
  // A flag that parses and changes nothing is a promise `x help test` cannot keep: without
  // `--affected` the whole suite runs, and a `--base` on the line would read as if it had not.
  const idle = flagString(ctx.args, 'base') !== undefined ? 'base' : 'dirty';
  if (flagString(ctx.args, 'base') !== undefined || flagBool(ctx.args, 'dirty')) {
    throw new BadFlagError({
      flag: idle,
      command: 'test',
      reason: 'only narrows a run together with --affected, and on its own it changes nothing',
      fix:
        idle === 'base'
          ? `x test --affected --base ${quoteArg(DEFAULT_BASE)}`
          : 'x test --affected --dirty',
    });
  }
  return undefined;
}

// The cast is guarded by the three lines above it and is the narrowing TS will not do on its own:
// `Array.isArray` is declared `value is any[]`, which does not remove `readonly JsonValue[]` from
// the union, so every branch here still carries the array arm however the check is written.
const asObject = (value: JsonValue | undefined): Readonly<Record<string, JsonValue>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, JsonValue>>)
    : {};

/**
 * The scope as `--json` carries it: the workspace answer, plus — in an app root — which test files
 * the import closure selected and why (`tests`). A narrowed run that does not say what it narrowed
 * to is indistinguishable from a full one.
 */
const scopeJson = (scope: AffectedScope, app: AppNarrowing<TestFile> | undefined): JsonValue =>
  app === undefined
    ? affectedScopeJson(scope)
    : { ...asObject(affectedScopeJson(scope)), tests: app.json };

/** The scope, carried onto whatever the shards reported. */
const withScope = (result: CommandResult, scope: JsonValue): CommandResult => ({
  ...result,
  data: { ...asObject(result.data), affected: scope },
});

/**
 * In an app root the diff narrows by import closure — `selectTests`, the rule `x affected` reports
 * as `data.tests` — since every slice shares the `apps/web` workspace. Outside one, by workspace.
 */
async function narrowAffected(
  discovered: readonly TestFile[],
  cwd: string,
  scope: AffectedScope,
): Promise<{ readonly files: readonly TestFile[]; readonly json: JsonValue }> {
  const inApp = await appTestScope(cwd, scope.root, scope.plan.changed);
  if (inApp === undefined) {
    return {
      files: discovered.filter((file) => inScope(file.path, scope.prefixes)),
      json: scopeJson(scope, undefined),
    };
  }
  const narrowed = narrowToApp(discovered, cwd, inApp);
  return { files: narrowed.kept, json: scopeJson(scope, narrowed) };
}

/** The selection that matched nothing, as one phrase for `cli.test.empty`. */
const describeSelection = (missing: { type?: string; filter?: string }): string =>
  [
    missing.type === undefined ? undefined : `type ${missing.type}`,
    missing.filter === undefined ? undefined : `"${missing.filter}"`,
  ]
    .filter((part) => part !== undefined)
    .join(' and ') || 'the selection';

export const testCommand: CliCommand = {
  spec: testSpec,
  async run(ctx: CommandContext): Promise<CommandResult> {
    const type = readOnlyType(ctx.args.positionals, ctx.cwd);
    const filter = flagString(ctx.args, 'filter');
    const filters = readFilters(filter);
    const sample = readSample(ctx.args);
    const seed = readSeed(ctx.args);
    const scope = await readAffectedScope(ctx);
    const discovered = await discoverTests(ctx.cwd, filters, type);
    if (discovered.length === 0) {
      const missing = missingSelection(type, filter);
      // `--allow-empty` is for a caller that COMPUTED the selection — a scoped runner handing over
      // the paths a diff touched, some of which hold no test yet. Green, spawning nothing, and
      // never read as "the suite passed": the line names the selection that matched nothing and
      // `data.files` is 0. Without the flag an empty selection stays X_TEST_NO_FILES, because a
      // typo'd `--filter` typed by hand is exactly the run that must not pass.
      if (flagBool(ctx.args, 'allow-empty')) {
        return ok('test', msg('cli.test.empty', { selection: describeSelection(missing) }), {
          data: { ...missing, files: 0, empty: true },
        });
      }
      throw new NoTestFilesError({ root: ctx.cwd, ...missing });
    }
    const narrowed =
      scope === undefined ? undefined : await narrowAffected(discovered, ctx.cwd, scope);
    const selected = narrowed === undefined ? discovered : narrowed.files;
    if (scope !== undefined && narrowed !== undefined && selected.length === 0) {
      // Green, and it spawns nothing — a `.md`-only diff genuinely re-checks nothing, and failing
      // a build for editing a doc is the wrong answer. It never reads as "the suite passed": the
      // summary counts the files that ran (zero) and `data.affected` names the diff it asked about,
      // so a caller can always tell "green because nothing is affected" from "green because
      // everything passed". Nothing reaches `runShards`, whose empty file list would be a
      // `bun test` with no arguments — that is, the whole suite.
      return ok('test', msg('cli.test.affected.none', { base: scope.selection.base }), {
        data: {
          ...(type === undefined ? {} : { type }),
          files: 0,
          affected: narrowed.json,
        },
      });
    }
    const files = sample === undefined ? selected : sampleFiles(selected, sample);
    const explicit = readWorkers(ctx.args);
    const floor = await readVerifyFloor(ctx.cwd);
    const isolate = flagBool(ctx.args, 'isolate') || floor?.isolate === true;
    const passthrough = ctx.args.passthrough;
    // The mode the workers really run in: a forwarded `-- --isolate` / `-- --no-isolate` wins, as
    // it does when `test-shards.ts` launches them.
    const isolated =
      passthrough.includes('--isolate') || (isolate && !passthrough.includes('--no-isolate'));
    const suite = suiteKey(ctx.cwd, type, isolated);
    // Only the whole suite's run is its measurement: a filtered, affected or sampled run is not,
    // nor one with forwarded flags (`-- --test-name-pattern`, `-- --bail`) that narrow or stop it.
    const whole =
      filters === undefined &&
      narrowed === undefined &&
      sample === undefined &&
      passthrough.length === 0;
    const plan = explicit === undefined ? await suitePlan(ctx.env, suite) : undefined;
    const requested = explicit ?? (plan as WorkerPlan).workers;
    // A serial type is one worker whatever `--workers` says. `test-passes.ts` makes the same call
    // off the FILES, which is what decides which files really run one at a time; this keeps the
    // width the run reports and reproduces with the one it ran at.
    const ceiling = type !== undefined && SERIAL_TYPES.includes(type) ? 1 : files.length;
    const workers = Math.max(1, Math.min(requested, ceiling));
    const result = await runShards({
      root: ctx.cwd,
      runner: seeded(ctx.runner, seed),
      env: ctx.env,
      files,
      workers,
      ...(isolate ? { isolate } : {}),
      ...(seed === undefined ? {} : { seed }),
      // Every run but a worker's own few files enters the machine ledger, so a second `x test` or
      // gate on the same box narrows or queues instead of doubling its memory.
      ...(files.length <= FREE_RUN_FILES
        ? {}
        : withLease(
            machineLease(ctx.env, {
              cwd: ctx.cwd,
              label: type === undefined ? 'x test' : `x test ${type}`,
              ...(type === undefined ? {} : { type }),
              ...(whole ? { suite } : {}),
              // An explicit width still reserves what one of this suite's workers costs.
              perWorkerBytes: plan?.perWorkerBytes ?? (await suiteWorkerBytes(ctx.env, suite)),
              ...(plan === undefined ? { exact: true } : {}),
            }),
          )),
      ...(filter === undefined ? {} : { filter }),
      ...(type === undefined ? {} : { type }),
      // `kept` is the corpus the run saw. `selected`, not `discovered`: with `--affected` the sample was taken from the narrowed
      // set, and reporting the whole tree as its total would name a corpus no run ever had.
      ...(sample === undefined ? {} : { sample: { kept: files.length, total: selected.length } }),
      // The fourth input to the split. Without it a failing shard's `fix:` re-splits the whole
      // corpus, so its shard 2 is a different shard 2 — reproducing nothing, which is the one
      // thing `reproduceFor` exists to prevent.
      ...(scope === undefined ? {} : { affected: scope.selection }),
      // The fifth input to the split, and the one a rerun most obviously needs: `--coverage`
      // changes what a run measures, and the reproduce line carries it back out.
      ...(ctx.args.passthrough.length === 0 ? {} : { passthrough: ctx.args.passthrough }),
    });
    return narrowed === undefined ? result : withScope(result, narrowed.json);
  },
};

const withLease = (
  lease: ReturnType<typeof machineLease>,
): { lease?: NonNullable<ReturnType<typeof machineLease>> } =>
  lease === undefined ? {} : { lease };
