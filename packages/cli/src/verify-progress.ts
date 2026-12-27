// What the gate writes to stderr WHILE it runs, in every render mode: a line per finished step and
// a heartbeat naming the steps still running. Both entries print their verdict only at the end, so
// a run killed mid-way left nothing (#589), and a harness that kills on SILENCE killed a healthy one.
// The line is JSON for a `--json` reader and a mark, step and seconds for a person (`render`).

import type { Clock } from '@ultimat3/core';
import { isUltimateError, systemClock } from '@ultimat3/core';
import { TEST_TYPES } from '@ultimat3/testing';
import { msg } from './messages';
import type { StepResult } from './output';
import type { ReaderOptions } from './output-findings';
import { fixForReader } from './output-findings';
import { quoteArg } from './shell-quote';
import { isTest } from './source-files';
import type { GateMemoryPlan } from './verify-memory';
import { inOneRun } from './verify-stalled-redact';
import type { VerifyStepName } from './verify-step';

/**
 * How often the heartbeat names the steps still running. Bounded by the silence budget of the
 * harness that runs the gate, not by cost: an agent runner or CI job that kills a process after
 * 30 minutes with no new output byte killed green gates that finished seconds past it, and one
 * step on a slow 2-core box can outlast that window on its own, so a line per finished step is
 * not enough. A minute is far inside any silence window a harness sets.
 */
export const HEARTBEAT_MS = 60_000;

/** A repeating timer that returns its own stop — injected so a test advances time, never sleeps. */
export type Every = (tick: () => void, intervalMs: number) => () => void;

/** Unref'd: a heartbeat must never be the thing that keeps a finished gate's process alive. */
const unrefInterval: Every = (tick, intervalMs) => {
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
};

/** `{"step":"lint","ok":true,"ms":21987}` — plus `"skipped":true` for a step that did not apply. */
export const stepLine = (step: StepResult): string =>
  JSON.stringify({
    step: step.name,
    ok: step.ok,
    ms: step.durationMs,
    ...(step.skipped === true ? { skipped: true } : {}),
  });

const SUITES: ReadonlySet<string> = new Set(TEST_TYPES);

/**
 * The narrowest command that runs a red step again: the suite over the test files its findings
 * name, or the step alone. Never the whole gate — a person fixing one step re-runs one step.
 */
export function narrowestRerun(step: StepResult, repoGate?: string): string {
  if (repoGate !== undefined) return `${repoGate} --only ${step.name} --json`;
  const files = [
    ...new Set(step.findings.flatMap((f) => (f.at !== undefined && isTest(f.at) ? [f.at] : []))),
  ];
  return SUITES.has(step.name) && files.length > 0
    ? `x test ${step.name} --filter ${quoteArg(files.join(','))} --json`
    : `x verify --only ${step.name} --json`;
}

/** `✓ lint 22.0s`, `○ seo 0.0s` (did not apply), `✗ unit 3.1s → x test unit --filter … --json`. */
export function humanStepLine(
  step: StepResult,
  reader: ReaderOptions = {},
  repoGate?: string,
): string {
  const mark = step.skipped === true ? '○' : step.ok ? '✓' : '✗';
  const line = `${mark} ${step.name} ${(step.durationMs / 1000).toFixed(1)}s`;
  return step.ok ? line : `${line} → ${fixForReader(narrowestRerun(step, repoGate), reader)}`;
}

/** `12m 3s`, `45s`: a person reading a CI log, not a parser — the step lines carry exact ms. */
export const elapsedLabel = (ms: number): string => {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  return minutes === 0 ? `${seconds}s` : `${minutes}m ${seconds % 60}s`;
};

/** `still running: unit (12m 3s), live (4m 0s)` — each step with the time since IT started. */
export const heartbeatLine = (running: ReadonlyMap<string, number>, now: number): string =>
  msg('cli.verify.stillRunning', {
    steps: [...running].map(([name, began]) => `${name} (${elapsedLabel(now - began)})`).join(', '),
  });

/** The two `VerifyContext` listeners a progress run hands the gate. */
export interface VerifyProgressHooks {
  readonly onStepStart: (name: VerifyStepName) => void;
  readonly onStep: (step: StepResult) => void;
}

export interface VerifyProgressOptions {
  readonly clock?: Clock;
  readonly every?: Every;
  /**
   * `json` (the default): `stepLine`, for a reader that parses stderr. `human`: `humanStepLine`,
   * for a person — `x verify` and `scripts/verify.ts` pass it when `--json` is unset.
   */
  readonly render?: 'json' | 'human';
  /** Who reads the human line's pointer: `x` is not every reader's command. */
  readonly reader?: ReaderOptions;
  /** The framework checkout has its own gate and cannot run app-scoped `x test`. */
  readonly repoGate?: string;
  /**
   * The memory story (`verify-memory.ts`): `plan` is written before the first step — the limit read
   * and each suite's worker plan — and `watch` samples the tree, its peak written after the last.
   * Plain lines in either render, as the heartbeat is: under `--json` a JSON line on stderr is a
   * finished step and nothing else, which is what a reader parsing stderr counts on.
   */
  readonly memory?: {
    readonly plan: () => Promise<GateMemoryPlan>;
    readonly watch: (phases: () => readonly string[]) => () => string;
  };
}

/**
 * Run the gate with progress on `write` (stderr), the heartbeat stopped however `run` ends. One
 * function for both entries (`x verify`, and `bun run verify` at the framework root), so the two
 * cannot print different lines; stdout is untouched, so `--json` stays one document there. It is also
 * where a run begins and ends for the credentials its children are given (`inOneRun`).
 */
export async function withVerifyProgress<T>(
  write: (line: string) => void,
  run: (hooks: VerifyProgressHooks) => Promise<T>,
  options: VerifyProgressOptions = {},
): Promise<T> {
  const clock = options.clock ?? systemClock;
  const running = new Map<string, number>();
  const say = (line: string): void => {
    try {
      write(line);
    } catch {
      // stderr closed under the gate: the verdict still reaches stdout.
    }
  };
  if (options.memory !== undefined) {
    // The plan is a report, never a gate: a coded refusal (a budget override that does not parse)
    // is said here and refused again by the step that reads it, and every other step still runs.
    try {
      for (const line of (await options.memory.plan()).lines) say(line);
    } catch (error) {
      if (!isUltimateError(error)) throw error;
      say(`${error.code}: ${error.cause}`);
    }
  }
  const peak = options.memory?.watch(() => [...running.keys()]);
  const stop = (options.every ?? unrefInterval)(() => {
    if (running.size === 0) return;
    // Inside a timer callback a throw is an uncaught exception: stderr closed under the gate must
    // not take the run down with it. The verdict still reaches stdout.
    try {
      write(heartbeatLine(running, clock.monotonic()));
    } catch {
      // Nowhere left to say it.
    }
  }, HEARTBEAT_MS);
  try {
    return await inOneRun(() =>
      run({
        onStepStart: (name) => {
          running.set(name, clock.monotonic());
        },
        onStep: (step) => {
          running.delete(step.name);
          write(
            options.render === 'human'
              ? humanStepLine(step, options.reader, options.repoGate)
              : stepLine(step),
          );
        },
      }),
    );
  } finally {
    stop();
    if (peak !== undefined) say(peak());
  }
}
