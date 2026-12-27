#!/usr/bin/env bun

// The one command a worker runs before reporting: for the units this checkout changed since it
// left `origin/main`, the cheap ratchets, coverage per touched unit, up to 20 of the touched test
// files run twice in one process (the step says how many it left out), and the serve-graph test when a
// source file moved — one verdict.
// Per-package coverage broken by a worker used to surface only in CI's `packages (n/3)`
// (create-ultimate at 94.44%, sweep 6); this asks the same question first.
//
//   bun run preflight [<path>…] [--json]
//
// Paths narrow the diff to what they prefix: a worker in a shared checkout names its own file set,
// and the units its teammates touched are neither run nor counted. A path that names nothing here is
// refused: narrowed to nothing, every step would be somebody else's and the verdict green.

// why: Bun.file answers for files alone, and a path may name a directory.
import { existsSync } from 'node:fs';
// why: Bun ships no path primitive; `/tmp/foo` is no `tmp/foo` of this checkout.
import { isAbsolute } from 'node:path';
import { parseScriptArgs } from './lib/args';
import { changedSinceBase } from './lib/changed-files';
import { unreleasedCheck } from './lib/changelog-unreleased-git';
import { scheduledNames, unitsToGate } from './lib/coverage-units';
import type { Finding } from './lib/log';
import { renderFinding, report } from './lib/log';
import { insideRoot, toPosix } from './lib/posix-path';
import { repoRoot, run } from './lib/run';
import { ScriptError } from './lib/script-error';
import { INERT } from './lib/script-usage';
import { stopTreeOnSignal } from './lib/stop-tree';
import { judgeParts } from './preflight-parts';
import type { RerunTargets } from './preflight-plan';
import {
  isOurs,
  movedSource,
  preflightSteps,
  rerunCandidates,
  rerunTargets,
  TOOLCHAIN_BINS,
  toolchainFinding,
  touchedUnits,
} from './preflight-plan';
import type { StepResult, StepRunner } from './preflight-step';
import { runCheap, runStep } from './preflight-step';

const SCRIPT = 'preflight';
export interface Preflight {
  readonly ok: boolean;
  readonly base: string | undefined;
  readonly touched: readonly string[];
  /** The named paths under which nothing changed: said, so a green over them is not read as theirs. */
  readonly unchanged: readonly string[];
  /** The touched test files run `PREFLIGHT_RERUN_EACH` times, and how many the cap left out. */
  readonly rerun: RerunTargets;
  readonly steps: readonly StepResult[];
  /** The findings that decide the verdict: in a changed file or a touched unit. */
  readonly ours: readonly Finding[];
  /** Red elsewhere in a shared checkout: printed, never counted. */
  readonly elsewhere: readonly Finding[];
  readonly notices: readonly Finding[];
}

/** A verdict reached before any step ran: one finding, counted. */
const refused = (base: string | undefined, finding: Finding): Preflight => ({
  ok: false,
  base,
  touched: [],
  unchanged: [],
  rerun: { paths: [], skipped: 0 },
  steps: [],
  ours: [finding],
  elsewhere: [],
  notices: [],
});

/**
 * A path as the diff spells it: `./packages/cli/`, `packages/./cli` and `/repo/packages/cli` are
 * `packages/cli`, and the root itself, `.` or in full, is `''`. None for a place outside the root,
 * and for a `..`: behind a symlink that is another folder than its spelling says.
 */
const asChanged = (root: string, path: string): string | undefined => {
  const inside = isAbsolute(path) ? insideRoot(root, `${path}/`) : toPosix(path);
  const names = inside?.split('/').filter((name) => name !== '' && name !== '.') ?? ['..'];
  return names.includes('..') ? undefined : names.join('/');
};

const under = (path: string, prefix: string): boolean =>
  prefix === '' || path === prefix || path.startsWith(`${prefix}/`);

export async function preflight(
  root: string,
  runner: StepRunner = run,
  scope: readonly string[] = [],
  /** Told each step as it settles: a preflight stopped half way has still said what it knew. */
  onStep: (result: StepResult) => void = () => undefined,
): Promise<Preflight> {
  // Before anything runs: without the toolchain, the step that notices points at a file no diff
  // touched, so its finding is counted as a teammate's and the verdict reads green.
  const missing: string[] = [];
  for (const bin of TOOLCHAIN_BINS)
    if (!(await Bun.file(`${root}/${bin}`).exists())) missing.push(bin);
  const uninstalled = toolchainFinding(missing);
  if (uninstalled !== undefined) return refused(undefined, uninstalled);
  const whole = await changedSinceBase(root);
  const changedUnder = (prefix: string): boolean =>
    whole.changed.some((path) => under(path, prefix));
  const named: string[] = [];
  const nowhere: string[] = [];
  for (const typed of scope) {
    const path = asChanged(root, typed);
    if (path !== undefined && (changedUnder(path) || existsSync(`${root}/${path}`)))
      named.push(path);
    else nowhere.push(typed);
  }
  const unchanged = named.filter((prefix) => !changedUnder(prefix));
  if (whole.base !== undefined && nowhere.length > 0) {
    return refused(whole.base, {
      code: 'X_CLI_BAD_FLAG',
      cause: `${nowhere.map((path) => (INERT.test(path) ? path : 'a path that is not one shell word')).join(', ')} is no path of this checkout as git prints one, there or deleted, so preflight would answer for a diff that is not there`,
      fix: 'git status --short   # name paths as this prints them, then: bun run preflight <path>',
    });
  }
  const inScope = (path: string): boolean =>
    named.length === 0 || named.some((prefix) => under(path, prefix));
  const diff = {
    ...whole,
    changed: whole.changed.filter(inScope),
    added: whole.added.filter(inScope),
  };
  if (diff.base === undefined) {
    return refused(undefined, {
      code: 'X_PREFLIGHT_BASE_MISSING',
      cause: 'this checkout has no origin/main, so preflight cannot tell which units it changed',
      fix: 'git fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main   # then: bun run preflight',
    });
  }
  const touched = touchedUnits(diff.changed, unitsToGate(root));
  const present = new Set<string>();
  for (const path of diff.changed)
    if (await Bun.file(`${root}/${path}`).exists()) present.add(path);
  const moved = movedSource(diff.changed, diff.added, (path) => present.has(path));
  for (const path of rerunCandidates(diff.changed))
    if (await Bun.file(`${root}/${path}`).exists()) present.add(path);
  const rerun = rerunTargets(diff.changed, touched, (path) => present.has(path));
  const scheduled = scheduledNames(root, touched);
  const steps = preflightSteps({ touched, moved, rerun, scheduled });
  const cheap = steps.filter((step) => !step.heavy);
  const results: StepResult[] = [];
  const settle = (result: StepResult): StepResult => {
    results.push(result);
    onStep(result);
    return result;
  };
  await runCheap(root, cheap, runner, settle);
  const heavy = steps.filter((step) => step.heavy);
  let red: string[] = [];
  let since = Date.now();
  for (const [at, step] of heavy.entries()) {
    const unit = step.partOf;
    if (unit !== undefined && heavy[at - 1]?.partOf !== unit) {
      red = [];
      since = Date.now();
    }
    const result = settle(await runStep(root, step, runner));
    if (unit === undefined) continue;
    if (!result.ok) red.push(step.name.replace(/^coverage /, ''));
    if (heavy[at + 1]?.partOf === unit) continue;
    settle({ name: `coverage ${unit}`, ms: 0, ...(await judgeParts(root, unit, red, since)) });
  }
  const all = results.flatMap((result) => result.findings);
  const ours = all.filter((finding) => isOurs(finding, touched, diff.changed));
  const unreleased = await unreleasedCheck(root, {});
  return {
    ok: ours.length === 0,
    base: diff.base,
    touched,
    unchanged,
    rerun,
    steps: results,
    ours,
    elsewhere: all.filter((finding) => !ours.includes(finding)),
    notices: unreleased.finding === undefined ? [] : [unreleased.finding],
  };
}

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;

/** One step's line: its mark, its time, and what is known beside it. */
const stepLine = (step: StepResult): string =>
  `${step.ok ? '✓' : '✗'} ${step.name} ${seconds(step.ms)}${step.note === undefined ? '' : ` — ${step.note}`}`;

if (import.meta.main) {
  // Stopped, it stops the suites it started: an orphan kept the ledger reservation it inherited.
  stopTreeOnSignal('preflight');
  const args = parseScriptArgs(Bun.argv.slice(2), {
    names: [],
    values: [],
    refuse: (unknown) =>
      new ScriptError({
        code: 'X_CLI_BAD_FLAG',
        cause: `unknown flag(s): ${unknown.map((name) => `--${name}`).join(', ')} — preflight takes --json alone`,
        fix: 'bun run preflight --json',
      }),
  });
  const result = await preflight(repoRoot(), run, args.positionals, (step) => {
    const codes = [...new Set(step.findings.map((finding) => finding.code))].join(', ');
    process.stderr.write(`${SCRIPT}: ${stepLine(step)}${codes === '' ? '' : ` (${codes})`}\n`);
  });
  const lines = [
    `touched: ${result.touched.join(', ') || 'no unit'} (since ${result.base ?? 'no base'})`,
    ...(result.unchanged.length === 0
      ? []
      : [`nothing changed under ${result.unchanged.join(', ')}: not in this verdict`]),
    ...result.steps.map(stepLine),
    ...result.elsewhere.map((finding) => `elsewhere, not counted:\n${renderFinding(finding)}`),
    ...result.notices.map((finding) => `notice, not counted:\n${renderFinding(finding)}`),
  ];
  const total = result.steps.reduce((sum, step) => sum + step.ms, 0);
  report(
    {
      ok: result.ok,
      script: SCRIPT,
      summary: result.ok
        ? `preflight green: ${String(result.steps.length)} step(s) over ${String(result.touched.length)} touched unit(s), ${seconds(total)} of step time`
        : `preflight red: ${String(result.ours.length)} finding(s) in what this checkout changed`,
      findings: result.ours,
      lines,
      data: result,
    },
    args.json,
  );
}
