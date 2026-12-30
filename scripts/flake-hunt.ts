#!/usr/bin/env bun

// The weekly flake hunt's three commands: `run` one shuffled round of a suite under a recorded seed,
// `file` the rounds' failures as one GitHub issue per test, and `close` the issues whose test has gone
// quiet or gone (`flake-hunt-close.ts`). `.github/workflows/flake-hunt.yml` runs all three; never a
// gate step — a red run is a lead to read, not a merge to block.
//
//   bun run scripts/flake-hunt.ts run --suite unit|live [--seed N] [--round N] [--json]
//   bun run scripts/flake-hunt.ts file <round.json…> [--json]
//   bun run scripts/flake-hunt.ts close [<round.json…>] [--dry-run] [--json]

import { renderFixShellArg } from '../packages/core/src/error-render';
import { closeQuiet } from './flake-hunt-close';
import type { Gh } from './flake-hunt-file';
import { fileIssues, issuesFor } from './flake-hunt-file';
import type { BunTest } from './flake-hunt-registered';
import type { HuntSuite, RoundDoc, Runner } from './flake-hunt-round';
import { HUNT_SUITES, huntRound, isSeed, randomSeed, roundFrom } from './flake-hunt-round';
import { QUIET_ROUNDS } from './flake-hunt-verdict';
import { flagBool, flagString, parseScriptArgs } from './lib/args';
import type { Finding, ScriptResult } from './lib/log';
import { report } from './lib/log';
import { repoRoot } from './lib/run';
import { ScriptError } from './lib/script-error';

const SCRIPT = 'flake-hunt';
const USAGE = 'bun run scripts/flake-hunt.ts run --suite unit --round 1 --json';

const badArgs = (cause: string): ScriptError =>
  new ScriptError({ code: 'X_CLI_BAD_FLAG', cause, fix: USAGE });

const isSuite = (value: string | undefined): value is HuntSuite =>
  HUNT_SUITES.some((suite) => suite === value);

const roundResult = (doc: RoundDoc): ScriptResult => ({
  ok: doc.ok,
  script: SCRIPT,
  summary: `${doc.suite} round ${doc.round}, seed ${doc.seed}: ${doc.ok ? 'green' : `${doc.failures.length} failing test(s)`}`,
  findings: doc.failures.map(
    (failure): Finding => ({
      code: 'X_FLAKE_HUNT_TEST_FAILED',
      cause: `${failure.file} > ${failure.test} failed under --randomize --seed=${doc.seed}`,
      fix: doc.rerun,
      at: failure.file,
    }),
  ),
  lines: [`  rerun: ${doc.rerun}`],
  data: doc,
});

/** The round documents at `paths`, and a finding for each path that is not one. */
async function readRounds(
  paths: readonly string[],
): Promise<{ readonly rounds: readonly RoundDoc[]; readonly unreadable: readonly Finding[] }> {
  const rounds: RoundDoc[] = [];
  const unreadable: Finding[] = [];
  for (const path of paths) {
    const text = await Bun.file(path)
      .text()
      .catch(() => undefined);
    const doc = text === undefined ? undefined : roundFrom(text);
    if (doc !== undefined) rounds.push(doc);
    else {
      unreadable.push({
        code: 'X_FLAKE_HUNT_UNREADABLE',
        cause: `${path} could not be read as a flake-hunt round document`,
        fix: `bun run scripts/flake-hunt.ts run --suite unit --json > ${renderFixShellArg(path, '<round.json>')}`,
      });
    }
  }
  return { rounds, unreadable };
}

async function fileCommand(
  paths: readonly string[],
  root: string,
  gh: Gh | undefined,
): Promise<ScriptResult> {
  if (paths.length === 0) throw badArgs('file names no round document to read');
  const { rounds, unreadable } = await readRounds(paths);
  const server = Bun.env['GITHUB_SERVER_URL'];
  const repo = Bun.env['GITHUB_REPOSITORY'];
  const id = Bun.env['GITHUB_RUN_ID'];
  const url = server && repo && id ? `${server}/${repo}/actions/runs/${id}` : undefined;
  const plans = issuesFor(rounds, url);
  const { filed, findings } = await fileIssues(plans, root, gh);
  return {
    ok: unreadable.length === 0 && findings.length === 0,
    script: SCRIPT,
    summary: `${rounds.length} round(s) read, ${plans.length} issue(s) to file, ${filed.length} filed`,
    findings: [...unreadable, ...findings],
    lines: filed.map((line) => `  ${line}`),
    data: { rounds: rounds.length, filed },
  };
}

async function closeCommand(
  paths: readonly string[],
  dryRun: boolean,
  root: string,
  deps: { readonly gh?: Gh; readonly bun?: BunTest },
): Promise<ScriptResult> {
  const { rounds, unreadable } = await readRounds(paths);
  // Which test failed in a round nobody can read is unknown: it may be the one about to be closed.
  if (unreadable.length > 0) {
    const summary = `${unreadable.length} round(s) could not be read: no issue is judged without them`;
    return { ok: false, script: SCRIPT, summary, findings: unreadable };
  }
  const { closed, kept, findings } = await closeQuiet({ root, rounds, dryRun, ...deps });
  return {
    ok: findings.length === 0,
    script: SCRIPT,
    summary: `${closed.length} issue(s) ${dryRun ? 'to close' : 'closed'}, ${kept.length} left open (closed after ${QUIET_ROUNDS} quiet rounds)`,
    findings,
    lines: [...closed, ...kept.map((line) => `left ${line}`)].map((line) => `  ${line}`),
    data: { closed, kept },
  };
}

const integerFlag = (raw: string | undefined, name: string): number | undefined => {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !isSeed(value)) {
    throw badArgs(`--${name} takes a whole number from 1 to 4294967295`);
  }
  return value;
};

/** The command line, answered; the round's spawn and `gh` are injected by the tests. */
export async function flakeHunt(
  argv: readonly string[],
  root: string,
  deps: { readonly runner?: Runner; readonly gh?: Gh; readonly bun?: BunTest } = {},
): Promise<ScriptResult> {
  // Named, so a mistyped `--dry-run` is refused and never closes an issue.
  const args = parseScriptArgs(argv, {
    names: ['suite', 'seed', 'round', 'dry-run'],
    values: ['suite', 'seed', 'round'],
    refuse: (unknown) => {
      throw badArgs(`flake-hunt takes no ${unknown.map((name) => `--${name}`).join(', ')}`);
    },
  });
  const [command, ...rest] = args.positionals;
  if (command === 'file') return fileCommand(rest, root, deps.gh);
  if (command === 'close') {
    return closeCommand(rest, flagBool(args, 'dry-run'), root, deps);
  }
  if (command !== 'run')
    throw badArgs(`unknown command ${command ?? '(none)'}: run, file or close`);
  const suite = flagString(args, 'suite');
  if (!isSuite(suite)) throw badArgs(`--suite takes ${HUNT_SUITES.join(' or ')}`);
  const seed = integerFlag(flagString(args, 'seed'), 'seed') ?? randomSeed();
  const round = integerFlag(flagString(args, 'round'), 'round') ?? 1;
  return roundResult(
    await huntRound({ root, suite, seed, round, ...(deps.runner ? { runner: deps.runner } : {}) }),
  );
}

if (import.meta.main) {
  const argv = Bun.argv.slice(2);
  const json = argv.includes('--json');
  try {
    report(await flakeHunt(argv, repoRoot()), json);
  } catch (cause) {
    if (!(cause instanceof ScriptError)) throw cause;
    report({ ok: false, script: SCRIPT, summary: 'refused', findings: [cause.toFinding()] }, json);
  }
}
