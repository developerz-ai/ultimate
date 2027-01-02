#!/usr/bin/env bun

// The weekly flake hunt's three commands: `run` one shuffled round of a suite under a recorded seed,
// `replay` the seeds of the open issues whose test passed in every round, and `file` what both said,
// one GitHub issue per test. `.github/workflows/flake-hunt.yml` runs them; never a gate step — a red
// run is a lead to read, not a merge to block.
//
//   bun run scripts/flake-hunt.ts run --suite unit|live [--seed N] [--round N] [--json]
//   bun run scripts/flake-hunt.ts replay <round.json…> [--json]
//   bun run scripts/flake-hunt.ts file <round.json…> [<replay.json>] [--json]

import { answersTo } from './flake-hunt-close';
import { readDocuments } from './flake-hunt-documents';
import type { Gh } from './flake-hunt-file';
import { fileIssues, issuesFor } from './flake-hunt-file';
import { giveAnswers } from './flake-hunt-issue';
import { type FileRunner, type Replay, replayOpen } from './flake-hunt-replay';
import type { RoundDoc, Runner } from './flake-hunt-round';
import { HUNT_SUITES, huntRound, isSeed, isSuite, randomSeed } from './flake-hunt-round';
import { flagString, parseScriptArgs } from './lib/args';
import type { Finding, ScriptResult } from './lib/log';
import { report } from './lib/log';
import { gh as ghRun } from './lib/release-due-gh';
import { repoRoot } from './lib/run';
import { ScriptError } from './lib/script-error';

const SCRIPT = 'flake-hunt';
const USAGE = 'bun run scripts/flake-hunt.ts run --suite unit --round 1 --json';

const badArgs = (cause: string): ScriptError =>
  new ScriptError({ code: 'X_CLI_BAD_FLAG', cause, fix: USAGE });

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

/** The number of this run of the workflow, one more each time: by it two hunts in a row are told. */
const huntNumber = (): number | undefined => {
  const number = Number(Bun.env['GITHUB_RUN_NUMBER'] ?? '');
  return number > 0 ? number : undefined;
};

async function fileCommand(
  paths: readonly string[],
  root: string,
  gh: Gh = ghRun,
): Promise<ScriptResult> {
  if (paths.length === 0) throw badArgs('file names no round document to read');
  const { rounds, replays, unreadable } = await readDocuments(paths);
  const server = Bun.env['GITHUB_SERVER_URL'];
  const repo = Bun.env['GITHUB_REPOSITORY'];
  const id = Bun.env['GITHUB_RUN_ID'];
  const url = server && repo && id ? `${server}/${repo}/actions/runs/${id}` : undefined;
  const plans = issuesFor(rounds, url);
  const answers = answersTo(replays, url, huntNumber());
  const failed = await fileIssues(plans, root, gh);
  const answered = await giveAnswers(answers, root, gh);
  const filed = [...failed.filed, ...answered.filed];
  const findings = [...unreadable, ...failed.findings, ...answered.findings];
  return {
    ok: findings.length === 0,
    script: SCRIPT,
    summary: `${rounds.length} round(s) read, ${plans.length} issue(s) to file, ${answers.length} open one(s) to answer`,
    findings,
    lines: filed.map((line) => `  ${line}`),
    data: { rounds: rounds.length, filed },
  };
}

const replayLine = ({ number, recorded, red, unread }: Replay): string => {
  const green = recorded.length - red.length - unread.length;
  const rest = [
    ...(red.length === 0 ? [] : [`still red under ${red.map(({ seed }) => seed).join(', ')}`]),
    ...(unread.length === 0 ? [] : [`no answer under ${unread.join(', ')}`]),
  ];
  return `  #${number}: ${[`green under ${green} of ${recorded.length} recorded seed(s)`, ...rest].join('; ')}`;
};

/** A seed still red is told to its issue and is no red run: the rounds of this hunt passed it. */
async function replayCommand(
  paths: readonly string[],
  root: string,
  deps: { readonly replayer?: FileRunner; readonly gh?: Gh },
): Promise<ScriptResult> {
  if (paths.length === 0) throw badArgs('replay names no round document to read');
  const { rounds, unreadable } = await readDocuments(paths);
  const { replays, findings } = await replayOpen({
    root,
    rounds,
    gh: deps.gh ?? ghRun,
    hunt: huntNumber(),
    ...(deps.replayer === undefined ? {} : { runner: deps.replayer }),
  });
  return {
    ok: unreadable.length === 0 && findings.length === 0,
    script: SCRIPT,
    summary: `${rounds.length} round(s) read, ${replays.length} open issue(s) whose test passed in all of them`,
    findings: [...unreadable, ...findings],
    lines: replays.map(replayLine),
    data: { replays },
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
  deps: {
    readonly runner?: Runner;
    readonly replayer?: FileRunner;
    readonly gh?: Gh;
  } = {},
): Promise<ScriptResult> {
  const args = parseScriptArgs(argv);
  const [command, ...rest] = args.positionals;
  if (command === 'file') return fileCommand(rest, root, deps.gh);
  if (command === 'replay') return replayCommand(rest, root, deps);
  if (command !== 'run')
    throw badArgs(`unknown command ${command ?? '(none)'}: run, replay or file`);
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
