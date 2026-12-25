// The shape of one gate step: its name, what it checks, whether it applies here, and how a host
// repo feeds it findings it could not produce on its own. Split from the step list so a step
// implementation can live beside the code it checks without importing the list.

import { errorDocsUrl } from '@ultimat3/core';
import type { AppTestScope } from './affected-tests';
import type { CoverageMap } from './coverage-lcov';
import type { ExecResult, Runner } from './exec';
import { execOutput } from './exec';
import type { Finding, ShardFacts, SlowFile, StepResult, TestServicesState } from './output';
import type { TestCounts } from './test-counts';
import type { MachinePace } from './verify-pace';
import type { StepTimeouts } from './verify-step-deadline';

/**
 * Every step of the gate, in cost order — cheapest and most informative first, and never a check
 * whose result would be meaningless because an earlier one failed. This list is the definition of
 * shippable: the framework repo and a generated app run exactly it, whole, or not at all.
 */
export const VERIFY_STEP_NAMES = [
  'typecheck',
  'lint',
  'boundaries',
  'filesize',
  'package-shape',
  'errors',
  'unit',
  'contract',
  'live',
  'job',
  // Its own step, not a rider on `job` or `contract`: those ask whether the tests someone WROTE
  // pass, and this asks what every primitive does when it actually runs with no test written — a
  // different question with a different fix (an override in `apps/web/exercise.ts`). After `job`,
  // the last suite it can stand beside without a browser; before `e2e`, the costliest.
  'exercise',
  'e2e',
  'eval',
  'drift',
  'contract-diff',
  'budgets',
  // A deliberate widening of a closed list rather than a `HostCheck`: an SEO gate
  // is a MECHANISM every app with a `site/` surface wants (axiom 8), not a rule one host repo
  // enforces — and `verifyCommand.run` passes no host checks at all, so the app path could not
  // have carried it. It runs beside `budgets` because both read the app the same load produced.
  'seo',
  // Here by the same test the SEO step above passed, and not a rider for the same reason:
  // `boundaries` asks whether an import was LEGAL and this asks whether a declaration
  // REACHED the running app, which is a different question with a different fix (axiom 4). It
  // costs no second app load — `budgets` already imported every module, and this reads the
  // registries that load filled. Until it existed, an app could ship every user-facing string as
  // `⟦key⟧` with `x verify` green, because nothing in the gate ever asked (issue #249).
  'i18n',
  // Here by the same test `seo` and `i18n` each passed: a rider must ask the SAME question
  // off the same data, and "was this import legal?" is not "does the permission this app grants
  // and requires exist?". Reported under `budgets` it would hand the reader a byte budget for an
  // authz defect (axiom 4). Until it existed, `x new` shipped an app that answered HTTP 500 with
  // X_PERMISSION_UNKNOWN on two of its three routes under a green gate: `defineRoles()` accepts an
  // undeclared grant in silence and `RouteGuard.permission` is a bare string. It costs no second
  // app load — `budgets` already imported every module, and this reads the registries that filled.
  'policy',
  'manifest',
  'roadmap',
] as const;

export type VerifyStepName = (typeof VERIFY_STEP_NAMES)[number];

/**
 * A rule the host repo enforces inside an existing step — the framework monorepo's package tier
 * table under `boundaries`, its generated manifest under `manifest`. A host adds findings to a
 * step; it can never add, remove, reorder or skip one.
 */
export type HostCheck = (root: string) => Promise<readonly Finding[]>;

/** `VerifyContext.tests`: `x test --affected`'s selection, and the suites that run whole anyway. */
export interface ChangedTestSelection {
  readonly scope: AppTestScope;
  readonly whole: readonly VerifyStepName[];
}

export interface VerifyContext {
  readonly root: string;
  readonly runner: Runner;
  /**
   * This process's own environment. Optional and defaulted to `Bun.env` at every reader
   * (`verify-tests.ts`'s `runSerial`/`runType`): every real caller's IS `Bun.env` already
   * (`cmd-verify.ts` passes `ctx.env`, itself `Bun.env`), so the default only matters to a test
   * that constructs a `VerifyContext` fixture and never mentions `env`.
   */
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly hostChecks?: Partial<Record<VerifyStepName, HostCheck>>;
  /**
   * How wide the parallel test steps go. Absent means `defaultWorkers()` — a knob, never a
   * narrowing: no value of it changes which steps run or what "green" means.
   */
  readonly workers?: number;
  /**
   * A fresh global per test file (`bun test --isolate`). Absent means `x.verify.json`'s
   * `"isolate"`, and absent there means off — the default since 22.7.
   */
  readonly isolate?: boolean;
  /**
   * One slice of an n-way CI split of each selected parallel step's file list (`--shard i/n`,
   * 1-based `index`). Only with `only`; `x verify merge` reassembles the verdict.
   */
  readonly shard?: {
    readonly index: number;
    readonly total: number;
    /** Bun `--timings` durations: greedy longest-first instead of round-robin. */
    readonly timings?: Readonly<Record<string, number>>;
  };
  /**
   * Some steps, by name — an iteration loop, and the one thing here that IS a narrowing. The
   * whole gate costs minutes (3m19s at the framework root on 12 cores, `As of 2026-09-23`), which
   * is the cost of asking a question about one step. A list (`x verify --only typecheck,lint`) runs
   * in ONE process, so an app's scoped runner stops paying a CLI boot and an app load per step.
   * It does not weaken axiom 5, and the two rules that keep it honest are mechanical rather than
   * remembered: a run with this set prints `NOT A GATE RUN` in the summary AND carries `notAGateRun`
   * in `--json` (`verify-run.ts`), so no reader of either can mistake it for the gate; and nothing
   * writes `x.verify.json`, so the suite floor cannot be lowered by a run that never executed the
   * suites — even a list naming every step. Green still means the no-flag run, unchanged. A single
   * name is accepted for the callers that narrow to one (`scripts/verify.ts`).
   */
  readonly only?: VerifyStepName | readonly VerifyStepName[];
  /**
   * `x verify --changed`: each suite but `eval` and those in `whole` runs what `x test --affected`
   * would (`narrowToApp` over `scope`: the closure's tests and every test the graph never read); a
   * suite left nothing spawns nothing; the unit floor is not judged on a subset. Absent: every test.
   */
  readonly tests?: ChangedTestSelection;
  /**
   * Per-step deadlines in milliseconds that beat `x.verify.json`'s `stepTimeoutMs`, which beat the
   * step class's declared number (`verify-deadline.ts`). A step past its deadline fails by name
   * with `X_VERIFY_STEP_TIMEOUT` and every process it started is killed.
   */
  readonly stepTimeoutMs?: StepTimeouts;
  /**
   * All the time this run has, in milliseconds from its start: what is left of the CI job around it.
   * No step's deadline lies past it, whatever its own number or `pace` says, so a step that hangs or
   * crawls is stopped and named here, before the job is cancelled over a log that names nothing.
   */
  readonly withinMs?: number;
  /**
   * How much slower this machine runs than the 4-core runner the declared deadlines were measured
   * on (`verify-pace.ts`): each step class's deadline, Bun's per-test default and a test's own
   * declared timeout (`ULTIMATE_TEST_PACE`) are multiplied by it. Measured by the entry point —
   * `x verify`, `x build`, the MCP host, the framework root's `scripts/verify.ts` — once, before
   * any step. Absent is the numbers as declared.
   */
  readonly pace?: MachinePace;
  /**
   * Called as each step finishes, in the order they finish. `--json` prints nothing until the run
   * ends, so a job cancelled mid-run left no trace of where it hung (#589): the command streams
   * one line per step to stderr through this, and stdout stays the single document.
   */
  readonly onStep?: (step: StepResult) => void;
  /**
   * Called as each step starts. The heartbeat (`verify-progress.ts`) names the steps between this
   * and `onStep`: one step can run longer than a harness's silence budget on its own.
   */
  readonly onStepStart?: (name: VerifyStepName) => void;
  /**
   * The gate as it was invoked HERE, for a `fix:` that has to run where it was raised: `x verify`
   * when absent, `bun run verify` from the framework root's own entry — where `x verify` answers
   * `X_NOT_IN_APP`.
   */
  readonly command?: string;
}

/** `ctx.command`'s default: the binary and the command, as an app types it. */
export const GATE_COMMAND = 'x verify';

export interface StepOutcome {
  readonly ok: boolean;
  readonly findings: readonly Finding[];
  readonly output?: string;
  /** Advice that does not fail the step; carried on a pass too (`StepResult.warnings`). */
  readonly warnings?: readonly string[];
  /** Test files that never ran to their end (`StepResult.neverRan`). */
  readonly neverRan?: number;
  /**
   * Processes this step actually used. `1` is a step that ran serially, and a reader has to be
   * able to tell "serial because nothing could isolate it" from "parallel and fast" without
   * reading the step list's source.
   */
  readonly workers?: number;
  /** Why `workers` is what it is — `4 workers (budget 4.0 GB)`. Printed on the step line. */
  readonly widthReason?: string;
  /** The step's slowest test files, slowest first (`test-timings.ts`): where its time went. */
  readonly slowest?: readonly SlowFile[];
  /** The CI slice this step ran, under `--shard`: which files, and a hash of the whole list. */
  readonly shard?: ShardFacts;
  /**
   * What the suite executed, for the steps that run one. Absent means this step spawned no test
   * process at all — a check step, or the `eval` step answering with declarations alone — and is
   * NOT the same as a suite that ran nothing, which is a number the ratchet acts on.
   */
  readonly tests?: TestCounts;
  /**
   * What the `unit` suite covered of the app's own tree, when this run did NOT judge it: a
   * `--shard` slice cannot hold a floor, so it hands its facts to `x verify merge`, which folds
   * every shard's and judges once.
   */
  readonly coverage?: CoverageMap;
  /**
   * What the `unit` suite covered of the app's own tree when this run DID judge it. `--json` drops
   * a green step's `output`, so the numbers ride in `data.coverage` where a reader can find them.
   */
  readonly measured?: CoverageNumbers;
  /** Set by `withTestServices` (`verify-live.ts`): whether the step's database answered. */
  readonly services?: TestServicesState;
  /** `boundaries` only: guard findings `guards/shipped.json`'s allow rows excused (`guards.ts`). */
  readonly allowed?: number;
}

/** The two percentages a judged run measured, and the source files they are over. */
export interface CoverageNumbers {
  readonly lines: number;
  readonly funcs: number;
  readonly files: number;
}

export interface VerifyStep {
  readonly name: VerifyStepName;
  readonly summary: string;
  /** Returns false to record the step as skipped rather than passed. */
  applies?(ctx: VerifyContext): Promise<boolean>;
  run(ctx: VerifyContext): Promise<StepOutcome>;
}

export const passed: StepOutcome = { ok: true, findings: [] };

export function fromExec(result: ExecResult, finding: Omit<Finding, 'docs'>): StepOutcome {
  if (result.ok) return { ok: true, findings: [], output: execOutput(result) };
  return {
    ok: false,
    findings: [{ ...finding, docs: errorDocsUrl(finding.code) }],
    output: execOutput(result),
  };
}

export const fromFindings = (findings: readonly Finding[]): StepOutcome => ({
  ok: findings.length === 0,
  findings,
});

/** What the host repo contributes to this step, or nothing. */
export const hostFindings = async (
  ctx: VerifyContext,
  step: VerifyStepName,
): Promise<readonly Finding[]> => (await ctx.hostChecks?.[step]?.(ctx.root)) ?? [];
