// Run a step list end to end and turn it into the one table every reader sees. Split from
// `cmd-verify.ts` because `x build` and the MCP host run the gate without going through the
// command: what a run means — never bail early, count what actually ran — belongs to neither.

import { errorDocsUrl, isUltimateError, renderThrowable, stringField } from '@ultimat3/core';
import type { PoolInput } from './concurrency-budget';
import { budgetReadings, withinLane } from './concurrency-budget';
import type { CoverageMap } from './coverage-lcov';
import { encodeCoverage } from './coverage-lcov';
import { msg } from './messages';
import type { CommandResult, Finding, JsonValue, StepResult } from './output';
import { takeDumpRewrite } from './schema-dump-drift-rewrite';
import { guardStep, raceDeadline } from './verify-deadline';
import { besideLive, e2eBesideLive } from './verify-e2e-lane';
import {
  floorRequires,
  readVerifyFloor,
  skippedSuiteFinding,
  vanishedSuiteFinding,
} from './verify-floor';
import { notApplicableHere, notApplicableWarnings } from './verify-framework-only';
import { leftOutLines, leftOutOfCi, leftOutSteps } from './verify-local-only';
import { overlapAllocations } from './verify-memory';
import { watchGate } from './verify-orphans';
import { inCi, judgeSkips } from './verify-skip-ceiling';
import { appliesReason, ranNothingReason, skipLines } from './verify-skip-reason';
import { failedBeforeDeadline, stalledOutput, stepTimeoutFinding } from './verify-stalled';
import { raceIdle, stalledOutcome } from './verify-stalled-idle';
import type { StoppedStep } from './verify-stalled-stop';
import { recordRuns, stopStep } from './verify-stalled-stop';
import type {
  CoverageNumbers,
  StepOutcome,
  VerifyContext,
  VerifyStep,
  VerifyStepName,
} from './verify-step';
import { GATE_COMMAND } from './verify-step';
import type { StepDeadline } from './verify-step-deadline';
import { stepDeadline, stepIdleMs, withinRun } from './verify-step-deadline';
import { isStrict, judgeUnrun, skipWhy } from './verify-strict';
import { suiteStepDeadline } from './verify-suite-deadline';
import { verifySummary } from './verify-summary';
import { resetTestDiscovery } from './verify-tests';

/**
 * Run every step, never bailing early: an agent fixing three things at once needs all
 * three findings from one run, not one per round-trip.
 *
 * `ctx.only` narrows the list to the steps it names, kept in declared order. The narrowing lives
 * HERE rather than in `cmd-verify.ts` so that every caller of the runner — the command, `x build`,
 * the MCP host — gets the banner and the `--json` flag with it, instead of one of them filtering a
 * list quietly.
 */
export async function runVerify(
  steps: readonly VerifyStep[],
  ctx: VerifyContext,
  readings: PoolInput = budgetReadings(ctx.env),
): Promise<CommandResult> {
  // The file list is one run's: the dev MCP host calls this again in one process, and a suite
  // written or deleted since the last call must be what this one judges.
  resetTestDiscovery();
  const floor = await readVerifyFloor(ctx.root);
  const only = onlyList(ctx.only);
  const ci = inCi(ctx.env ?? Bun.env);
  // A step the floor's `localOnly` names is a developer's, not CI's (`verify-local-only.ts`).
  const selected = steps.filter(
    (step) =>
      (only === undefined || only.includes(step.name)) &&
      !leftOutOfCi(floor?.localOnly, step.name, ci, only),
  );
  const leftOut = leftOutSteps(
    floor?.localOnly,
    steps.map((step) => step.name),
    ci,
    only,
  );
  const byName = new Map<string, StepResult>();
  // Per step: the numbers a judged run measured, or — under `--shard`, which cannot judge — the
  // `facts` its slice covered, for `x verify merge` to fold.
  const coverage = new Map<string, JsonValue>();
  // Per step that ran no check: why, in words — `data.skipReasons` and one human line each.
  const unrun = new Map<string, string>();
  // One per run: a step's tag is `<step>@<run>`, so two gates on one machine never kill each
  // other's children.
  const runId = crypto.randomUUID().slice(0, 8);
  const startedAt = Date.now();
  const watch = watchGate(runId);
  const run = async (step: VerifyStep, stepCtx: VerifyContext): Promise<void> => {
    // A progress listener, like `onStep` below: one that throws must not take the gate down.
    try {
      ctx.onStepStart?.(step.name);
    } catch {
      // The step still runs; its line still reaches `onStep` and the document.
    }
    const execute = () => runStep(step, stepCtx, floor, runId, startedAt);
    const lane = Number(stepCtx.env?.['ULTIMATE_LANE_BYTES']);
    const ran = await (lane > 0 ? withinLane(lane, execute) : execute());
    byName.set(step.name, ran.result);
    if (ran.unrun !== undefined) unrun.set(step.name, ran.unrun);
    if (ran.coverage !== undefined) {
      coverage.set(step.name, { facts: encodeCoverage(ran.coverage) });
    } else if (ran.measured !== undefined) {
      const { lines, funcs, files } = ran.measured;
      coverage.set(step.name, { lines, funcs, files });
    }
    // Told as it finishes, never at the end: the caller streams it, so a cancelled job's log
    // ends on the last step that finished (#589). A progress line is not the verdict: a listener
    // that throws — stderr closed under it — must not take the gate down with it.
    try {
      ctx.onStep?.(ran.result);
    } catch {
      // Nothing to report it on; the document on stdout still carries the step.
    }
  };
  const began = performance.now();
  // The static steps wait for the serial suites and then run BESIDE the first one listed: `live`
  // in a whole gate, `eval` in CI's static part (the `live` shards may name no other step). A list
  // with no serial suite — a one-step `--only` among them — keeps declared order.
  // The second serial lane (`verify-e2e-lane.ts`): `e2e` beside `live`, its children stripped of
  // every service URL, in a package monorepo only — so only when `live` is listed.
  const names = selected.map((step) => step.name);
  const e2eLane = runsBeside('e2e', names, ctx.root);
  const grouped = selected.filter((step) => runsBeside(step.name, names, ctx.root));
  const anchor = selected.find(
    (step) => SERIAL_SUITES.includes(step.name) && !grouped.includes(step),
  );
  const env = ctx.env ?? Bun.env;
  const allowances = await overlapAllocations(
    names,
    readings,
    ctx.root,
    ctx.isolate ?? floor?.isolate ?? false,
    ctx.workers,
  );
  const beside = grouped.filter((step) => allowances.has(step.name));
  let pending: Promise<void> | undefined;
  const join = async (): Promise<void> => {
    await pending;
    pending = undefined;
  };
  // Isolation is the floor file's unless the caller said: absent in both is off (22.7).
  const isolate = ctx.isolate ?? floor?.isolate;
  const base: VerifyContext = {
    ...ctx,
    runner: watch.over(ctx.runner),
    ...(isolate === undefined ? {} : { isolate }),
  };
  const ctxFor = (step: VerifyStep): VerifyContext => {
    const bytes = allowances.get(step.name);
    if (bytes === undefined) return base;
    const lane = { ULTIMATE_LANE_BYTES: String(bytes) };
    return {
      ...base,
      env: { ...env, ...lane },
      runner: (command, options) =>
        base.runner(command, { ...options, env: { ...options.env, ...lane } }),
    };
  };
  for (const step of selected) {
    if (beside.includes(step)) continue;
    if (step === anchor && beside.length > 0) {
      pending = Promise.all(
        beside.map((other) => {
          const lane = ctxFor(other);
          return run(other, other.name === 'e2e' ? besideLive(lane) : lane);
        }),
      ).then(() => undefined);
    } else if (!allowances.has(step.name)) {
      await join();
    }
    const stepCtx = ctxFor(step);
    await run(step, step.name === 'e2e' && e2eLane ? besideLive(stepCtx) : stepCtx);
  }
  await join();
  // Never in a `finally`: a run that threw may have steps still going, and the watcher ends those.
  watch.done();
  // Reported in the declared order, whatever order the steps finished in: the table, `--json` and
  // every gate parsing either read the same sequence they always did.
  const results = selected.flatMap((step) => {
    const result = byName.get(step.name);
    return result === undefined ? [] : [result];
  });
  const failedSteps = results.filter((step) => !step.ok).map((step) => step.name);
  const skippedSteps = results.filter((step) => step.skipped === true).map((step) => step.name);
  // WALL time, not the sum of step times: with steps overlapping, the sum overstates what a run
  // costs, and the wall clock is the number a CI job waits on.
  const totalMs = Math.round(performance.now() - began);
  // In declared order, like the table. Under `"strict": false`, the written opt-out, the skipped
  // steps no `skip` why excuses are a WARNING on every run; strict (the default) made each one red.
  const skipReasons = Object.fromEntries(
    results.flatMap((step) => {
      const reason = unrun.get(step.name);
      return reason === undefined ? [] : [[step.name, reason] as const];
    }),
  );
  const unwaived = isStrict(floor)
    ? []
    : skippedSteps.filter((name) => unrun.has(name) && skipWhy(floor, name) === undefined);
  const lines = [
    ...skipLines(skipReasons, unwaived, new Set(failedSteps)),
    ...leftOutLines(leftOut),
  ];
  const summary = verifySummary({
    results,
    failed: failedSteps,
    skipped: skippedSteps,
    totalMs,
  });
  return {
    ok: failedSteps.length === 0,
    command: 'verify',
    // Rendered through the catalog like every other summary this file emits; the machine marker
    // is `data.notAGateRun` below. It was a bare `NOT A GATE RUN` constant, which put one
    // user-facing string outside `messages.ts` for a fact `--json` was already carrying twice.
    summary: only === undefined ? summary : msg('cli.verify.notAGateRun', { summary }),
    steps: results,
    ...(lines.length === 0 ? {} : { lines }),
    // `skipped` is a list beside `failed` and not a count, because the two answer the same kind of
    // question — *which* steps, not how many — and a caller ratcheting on coverage needs the names.
    data: {
      failed: failedSteps,
      skipped: skippedSteps,
      durationMs: totalMs,
      ...(unrun.size === 0 ? {} : { skipReasons }),
      ...(unwaived.length === 0 ? {} : { unwaived }),
      // The steps `localOnly` left out of this CI run, with their why: omitted coverage, said.
      ...(Object.keys(leftOut).length === 0 ? {} : { localOnly: leftOut }),
      // A BOOLEAN beside the banner, so a reader of `--json` never has to substring-match a
      // summary line to learn that this run checked one thing.
      // `only` is always the LIST, in declared order — one name is a list of one.
      ...(only === undefined ? {} : { notAGateRun: true, only: [...only] }),
      ...(coverage.size === 0 ? {} : { coverage: Object.fromEntries(coverage) }),
      // The machine the deadlines were stretched for, when the entry point measured one: a step
      // that timed out at ×1 and one that timed out at ×6 are different findings.
      ...(ctx.pace === undefined ? {} : { pace: { ...ctx.pace } }),
    },
    // The step's own status: one step, so `failedSteps` is that step and nothing else.
    exitCode: failedSteps.length === 0 ? 0 : 1,
  };
}

/** One name or several, as one list — the context accepts both, every reader here wants a list. */
const onlyList = (only: VerifyContext['only']): readonly string[] | undefined =>
  only === undefined ? undefined : typeof only === 'string' ? [only] : only;

/**
 * `x verify`'s wall time was the SUM of 20 serial steps (#14, the DX ledger): measured locally, 395s,
 * of which `lint`, `boundaries`, `filesize`, `package-shape` and `errors` were 127s spent while
 * nothing else ran. They read the tree and write nothing a later step reads (`lint` is biome over
 * files; the rest are in-process scans), so they run BESIDE the serial suites — `live` and `e2e`
 * are one worker each, Postgres- and browser-bound, and mostly waiting. `typecheck` stays first
 * and alone: `tsc -b` writes `.tsbuildinfo` and `dist/`, and `unit` saturates every core.
 * `manifest` joined them 2026-09-23: it compares committed files against the code and writes
 * nothing, and at the repo root its host checks are ~20 whole-tree reads that sat alone at the end.
 */
export const BESIDE_SERIAL_SUITES: ReadonlySet<VerifyStepName> = new Set<VerifyStepName>([
  'lint',
  'boundaries',
  'filesize',
  'package-shape',
  'errors',
  'manifest',
]);

/** The consecutive run of steps the static group overlaps, in the order `VERIFY_STEP_NAMES` holds. */
export const SERIAL_SUITES: readonly VerifyStepName[] = ['live', 'job', 'exercise', 'e2e', 'eval'];

/**
 * Whether `step` may run beside the serial suites at `root`, with `selected` the run's steps: the
 * static group, and the one long step that shares nothing with them. In a package monorepo that is
 * `e2e` (`verify-e2e-lane.ts`). In an app it is `exercise`: a child with its own clock, sealed
 * network and scratch database, which reads the app and writes nothing a suite reads. Waiting its
 * turn it was 1.4-2.7 s of a fresh scaffold's gate and 6.6 s of `examples/dummy`'s (CI, 2026-12-24).
 */
export const runsBeside = (
  step: VerifyStepName,
  selected: readonly VerifyStepName[],
  root: string,
): boolean =>
  BESIDE_SERIAL_SUITES.has(step) ||
  (e2eBesideLive({ root }) ? step === 'e2e' && selected.includes('live') : step === 'exercise');

async function runStep(
  step: VerifyStep,
  ctx: VerifyContext,
  floor: Awaited<ReturnType<typeof readVerifyFloor>>,
  runId: string,
  startedAt: number,
): Promise<{
  readonly result: StepResult;
  readonly coverage?: CoverageMap;
  readonly measured?: CoverageNumbers;
  /** Why the step ran no check, when it ran none: a skip, a vanished suite, or strict red. */
  readonly unrun?: string;
}> {
  const command = ctx.command ?? GATE_COMMAND;
  // Inside the step's own failure, like a throwing `run`: an `applies` that threw escaped every
  // catch and aborted the whole gate, which is the one outcome `runVerify` exists to prevent.
  let applies: boolean;
  try {
    applies = step.applies === undefined ? true : await step.applies(ctx);
  } catch (error) {
    return {
      result: {
        name: step.name,
        ok: false,
        durationMs: 0,
        findings: [findingOf(error, step.name, command)],
      },
    };
  }
  if (!applies) {
    // A skip this repo already ruled out is not a skip. The step ran here before — the floor is
    // that claim, committed — so "nothing to check" now means the suite was deleted, and the
    // gate says so on the step's own line rather than counting one more thing not to worry
    // about. Recorded as failed and NOT as skipped, so every reader of a step table sees it:
    // the summary, `data.failed`, and the reference-app gate's own red list.
    const required = floorRequires(floor, step.name);
    const reason = appliesReason(step.name);
    // A framework-only step in an app does not apply at all: no why owed, none to keep, no `unrun`
    // (so `"strict": false` lists it nowhere) — a why the app still carries only warns.
    if (!required && (await notApplicableHere(ctx.root, step.name))) {
      const warnings = notApplicableWarnings(floor, step.name);
      const skip = { name: step.name, ok: true, durationMs: 0, skipped: true, findings: [] };
      return { result: warnings.length === 0 ? skip : { ...skip, warnings } };
    }
    // Strict: a step no floor line requires and no `skip` why excuses is red the same way.
    const strict = judgeUnrun(floor, step.name, reason, required, command);
    const red = required || strict.length > 0;
    return {
      result: {
        name: step.name,
        ok: !red,
        durationMs: 0,
        skipped: !red,
        findings: required ? [vanishedSuiteFinding(step.name, command)] : strict,
      },
      unrun: reason,
    };
  }
  const started = performance.now();
  // The deadline: a step that hangs fails BY NAME and its processes are killed, instead of eating
  // the CI job's whole timeout and leaving a log that says nothing (#589). The step runs on a
  // guarded runner, so everything it starts carries its tag — that is what the kill finds.
  // A suite's own number grows with its files (`verify-suite-deadline.ts`), never past 45 min;
  // sized only when no written number would replace it anyway.
  const written = [ctx.stepTimeoutMs, floor?.stepTimeoutMs];
  const named = written.some((table) => table !== undefined && Object.hasOwn(table, step.name));
  const own = stepDeadline(
    step.name,
    written,
    ctx.pace?.factor ?? 1,
    named ? undefined : await suiteStepDeadline(ctx, step.name),
  );
  const deadline = withinRun(own, ctx.withinMs, Date.now() - startedAt);
  const tag = `${step.name}@${runId}`;
  const guard = guardStep(ctx.runner, tag);
  const record = recordRuns(guard.runner);
  // And an idle limit inside it: children silent and off-CPU that long are a hang, stopped by the
  // same kill (`verify-stalled-idle.ts`, `X_VERIFY_STEP_STALLED`).
  const work = step.run({ ...ctx, runner: record.runner }).catch(
    (error: unknown): StepOutcome => ({
      ok: false,
      findings: [findingOf(error, step.name, command)],
    }),
  );
  const idleMs = stepIdleMs(step.name, floor?.idleTimeoutMs);
  // The deadline can win over work that never settles, and then nothing awaits the idle watch:
  // ended here, or it reads the process table every tick for the rest of a long-lived verifier.
  const idle = new AbortController();
  const raced = await raceDeadline(
    raceIdle(work, guard, idleMs, { signal: idle.signal }),
    deadline.ms,
  ).finally(() => idle.abort());
  const stop = () => stopStep({ selecting: ctx, step: step.name, runId, guard, record });
  const outcome: StepOutcome = raced.timedOut
    ? expired(step.name, deadline, await stop(), command)
    : raced.value.stalled
      ? stalledOutcome(step.name, raced.value.stall, await stop(), command)
      : raced.value.value;
  // A suite that executed nothing did not run, whatever its exit code says: `bun test` exits 0
  // over an all-skipped file, so the counts are the only channel that can tell the two apart.
  // ONE definition of "nothing ran", read twice, because the floor decides which of the two
  // things it means — exactly as it already does for a step whose `applies` said no.
  const tests = outcome.tests;
  // A shard's slice may hold nothing, or only skipped tests, and still be a correct slice: the
  // "did the suite run at all" question is asked by `x verify merge`, on the summed counts.
  const nothingRan = tests !== undefined && tests.ran === 0 && outcome.shard === undefined;
  const required = floorRequires(floor, step.name);
  // A step the floor requires whose suite executed nothing is the same vanished suite as a step
  // with no files at all — the run just had to finish before it could be seen. Appended to the
  // step's own findings so `data.failed`, the counts and every gate reading this table carry it.
  // Unless the step already said why: a `live` step whose services could not start carries that
  // finding itself, and a second one here would bury the cause under its symptom.
  const explained = outcome.services === 'unavailable' && outcome.findings.length > 0;
  const vanished =
    nothingRan && required && !explained ? [skippedSuiteFinding(step.name, tests.skipped)] : [];
  const unrun = nothingRan ? ranNothingReason(tests) : undefined;
  const strict = unrun === undefined ? [] : judgeUnrun(floor, step.name, unrun, required, command);
  // A `skip` why over a suite that RAN tests is stale: said on the step, never red. Only on counts
  // a whole run holds — a shard's slice is `x verify merge`'s to judge on the sum, and a step that
  // spawned nothing (`--changed`) proves nothing either way.
  const staleWhy =
    tests !== undefined &&
    tests.ran > 0 &&
    outcome.shard === undefined &&
    skipWhy(floor, step.name) !== undefined
      ? [msg('cli.verify.waiverStale', { step: step.name })]
      : [];
  // A mostly skipped suite, judged where the verdict is: CI, and only a whole run (a shard's
  // share is judged by `x verify merge`, on the sum). A laptop without services stays a dev loop.
  const skips =
    outcome.shard === undefined && inCi(ctx.env ?? Bun.env)
      ? judgeSkips(step.name, tests, floor?.skipCeiling, {
          strictWithDatabase: isStrict(floor) && required && outcome.services === 'reached',
        })
      : { findings: [], warnings: [] };
  const rewritten = await takeDumpRewrite(ctx.root, tag, startedAt);
  const warnings = [...(outcome.warnings ?? []), ...rewritten, ...skips.warnings, ...staleWhy];
  return {
    result: {
      name: step.name,
      ok: outcome.ok && vanished.length === 0 && strict.length === 0 && skips.findings.length === 0,
      durationMs: Math.round(performance.now() - started),
      // Without a floor to require it, a suite that ran nothing is a SKIP and not a pass (#434):
      // the `e2e` step printed `✓ e2e 46ms` over its one skipped test, which is the one thing a
      // step table may never do — a reader cannot tell a lane that ran from a lane that did not.
      skipped: nothingRan && !required && strict.length === 0,
      findings: [...outcome.findings, ...vanished, ...strict, ...skips.findings],
      ...(outcome.output === undefined ? {} : { output: outcome.output }),
      ...(warnings.length === 0 ? {} : { warnings }),
      ...(outcome.neverRan === undefined ? {} : { neverRan: outcome.neverRan }),
      ...(outcome.workers === undefined ? {} : { workers: outcome.workers }),
      ...(outcome.widthReason === undefined ? {} : { widthReason: outcome.widthReason }),
      ...(outcome.slowest === undefined || outcome.slowest.length === 0
        ? {}
        : { slowest: outcome.slowest }),
      ...(outcome.shard === undefined ? {} : { shard: outcome.shard }),
      ...(tests === undefined ? {} : { tests }),
      ...(outcome.services === undefined ? {} : { services: outcome.services }),
      ...(outcome.allowed === undefined ? {} : { allowed: outcome.allowed }),
    },
    ...(outcome.coverage === undefined ? {} : { coverage: outcome.coverage }),
    ...(outcome.measured === undefined ? {} : { measured: outcome.measured }),
    ...(unrun === undefined ? {} : { unrun }),
  };
}

/** The timed-out step's outcome: the finding naming what was in flight, over what it last printed. */
function expired(
  step: VerifyStepName,
  deadline: StepDeadline,
  { expiry, report }: StoppedStep,
  command: string,
): StepOutcome {
  const output = stalledOutput(expiry);
  const failed = failedBeforeDeadline(step, expiry, command);
  return {
    ok: false,
    findings: [
      stepTimeoutFinding(step, deadline, expiry, command, report),
      ...(failed === undefined ? [] : [failed]),
    ],
    ...(output === undefined ? {} : { output }),
  };
}

function findingOf(error: unknown, step: string, command: string): Finding {
  // A coded throw already carries its instruction: print its code and its fix, never the gate's
  // own rerun, which only repeats the step that just threw (an `X_ENV_MISSING` under `manifest`).
  // `stringField` because the read may fight back, like `renderThrowable` below.
  if (isUltimateError(error)) {
    const [code, cause, fix] = ['code', 'cause', 'fix'].map((key) => stringField(error, key));
    if (code !== undefined && cause !== undefined && fix !== undefined && fix !== '') {
      return {
        code: 'X_VERIFY_FAILED',
        cause: `step "${step}" threw ${code}: ${cause}`,
        fix,
        docs: errorDocsUrl('X_VERIFY_FAILED'),
      };
    }
  }
  // A step may throw anything, including an Error that fights being read: `instanceof` runs a
  // Proxy's `getPrototypeOf` trap and `.message` runs a getter, so a hostile throw would take the
  // gate's own report down with it — the one message that may never be lost.
  const cause = renderThrowable(error);
  return {
    code: 'X_VERIFY_FAILED',
    cause: `step "${step}" threw: ${cause}`,
    fix: `${command} --json`,
    docs: errorDocsUrl('X_VERIFY_FAILED'),
  };
}
