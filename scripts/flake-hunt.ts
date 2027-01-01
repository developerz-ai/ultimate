#!/usr/bin/env bun

// The weekly flake hunt's three commands: `run` one shuffled round of a suite under a recorded seed,
// `replay` the seeds of the open issues whose test passed in every round, and `file` what both said,
// one GitHub issue per test. `.github/workflows/flake-hunt.yml` runs them; never a gate step — a red
// run is a lead to read, not a merge to block.
//
//   bun run scripts/flake-hunt.ts run --suite unit|live [--seed N] [--round N] [--json]
//   bun run scripts/flake-hunt.ts replay <round.json…> [--json]
//   bun run scripts/flake-hunt.ts file <round.json…> [<replay.json>] [--json]

import { renderFixShellArg } from '../packages/core/src/error-render';
import { answersTo } from './flake-hunt-close';
import type { Gh } from './flake-hunt-file';
import { fileIssues, issuesFor } from './flake-hunt-file';
import { type FileRunner, type Replay, replayOpen } from './flake-hunt-replay';
import type { HuntSuite, RoundDoc, Runner } from './flake-hunt-round';
import { HUNT_SUITES, huntRound, isSeed, randomSeed } from './flake-hunt-round';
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

const isRound = (data: Partial<RoundDoc>): data is RoundDoc =>
  isSuite(data.suite) &&
  typeof data.seed === 'number' &&
  Array.isArray(data.failures) &&
  Array.isArray(data.passed);

interface Documents {
  readonly rounds: readonly RoundDoc[];
  readonly replays: readonly Replay[];
  readonly unreadable: readonly Finding[];
}

/** The `--json` documents `run` and `replay` wrote, read back: each one's `data` says whose it is. */
async function readDocuments(paths: readonly string[]): Promise<Documents> {
  const rounds: RoundDoc[] = [];
  const replays: Replay[] = [];
  const unreadable: Finding[] = [];
  for (const path of paths) {
    let data: (Partial<RoundDoc> & { readonly replays?: unknown }) | undefined;
    try {
      data = (JSON.parse(await Bun.file(path).text()) as { data?: typeof data } | null)?.data;
    } catch {
      // Left undefined: reported below with every other document that is neither.
    }
    if (data !== undefined && isRound(data)) rounds.push(data);
    else if (Array.isArray(data?.replays)) replays.push(...(data.replays as Replay[]));
    else {
      unreadable.push({
        code: 'X_FLAKE_HUNT_UNREADABLE',
        cause: `${path} is not a flake-hunt round document`,
        fix: `bun run scripts/flake-hunt.ts run --suite unit --json > ${renderFixShellArg(path, '<round.json>')}`,
      });
    }
  }
  return { rounds, replays, unreadable };
}

async function fileCommand(
  paths: readonly string[],
  root: string,
  gh: Gh | undefined,
): Promise<ScriptResult> {
  if (paths.length === 0) throw badArgs('file names no round document to read');
  const { rounds, replays, unreadable } = await readDocuments(paths);
  const server = Bun.env['GITHUB_SERVER_URL'];
  const repo = Bun.env['GITHUB_REPOSITORY'];
  const id = Bun.env['GITHUB_RUN_ID'];
  const url = server && repo && id ? `${server}/${repo}/actions/runs/${id}` : undefined;
  const plans = issuesFor(rounds, url);
  const { resolved, noted } = answersTo(replays, url);
  const { filed, findings } = await fileIssues(plans, root, gh, resolved, noted);
  return {
    ok: unreadable.length === 0 && findings.length === 0,
    script: SCRIPT,
    summary: `${rounds.length} round(s) read, ${plans.length} issue(s) to file, ${resolved.length} to close, ${filed.length} call(s) made`,
    findings: [...unreadable, ...findings],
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
  const replays = await replayOpen({
    root,
    rounds,
    gh: deps.gh ?? ghRun,
    ...(deps.replayer === undefined ? {} : { runner: deps.replayer }),
  });
  return {
    ok: unreadable.length === 0,
    script: SCRIPT,
    summary: `${rounds.length} round(s) read, ${replays.length} open issue(s) whose test passed in all of them`,
    findings: unreadable,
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
