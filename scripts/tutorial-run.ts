#!/usr/bin/env bun
// Enforce, on a scratch scaffold built from this checkout, that Getting started and tutorials 1–4
// run as written: each `bash` and `diff` fence in page order, held to the output the page shows. A
// page nobody runs drifts a line at a time — Tutorial 2, run command by command on 2026-11-02, did
// not end green, and until 2026-12-24 Getting started edited files no scaffold has.
//
// WHAT RUNS: every bash fence, in one shell session per fence that carries its directory to the
// next, except one marked `<!-- no-run: why -->` on the line above (a server that runs until
// stopped, a step needing Docker). It must exit zero, unless the page's own summary for it starts
// with `✗`. Every diff fence is applied to the file its `+++ b/<path>` names: each line it removes
// or keeps must be there.
//
// WHAT IS HELD: a `text` fence after a command by its `✓`/`✗` summary lines, a `json` fence by the
// whole output. `…` is the page marking a span variable — a timing, an id; the rest is literal.
//
// TWO SUBSTITUTIONS. `bunx create-ultimate` runs this checkout's `create-ultimate`, then points the
// new app's `@ultimat3/*` ranges at `packages/*` (`scaffold-smoke-overrides.ts`), so the run proves
// this tree rather than the last published release. `bun run dev` returns once the server says it is
// ready and leaves it up for the fences after it, until the page ends.
//
// NOT IN `ci`: its own workflow, `.github/workflows/tutorial-run.yml`, on a push to `main` touching
// a tutorial or a generator. It installs and gates a scaffold several times; ci's clock does not pay.
//
//   bun run scripts/tutorial-run.ts [--json]

// why: a scratch directory for the run to start in; Bun has no temporary-directory or path API.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { quoteArg } from '../packages/cli/src/shell-quote';
import { TEST_COMPOSE_PATH } from '../packages/cli/src/templates/scaffold-test-services';
import { redactedText } from '../packages/cli/src/verify-stalled-redact';
import { parseScriptArgs } from './lib/args';
import type { Finding, ScriptResult } from './lib/log';
import { report } from './lib/log';
import { LONG_RUN_TIMEOUT_MS, repoRoot, run } from './lib/run';
import { strangerEnv } from './lib/stranger-env';
import type { TutorialEdit, TutorialStep } from './lib/tutorial-steps';
import { applyEdit, matchesSummary, summaryLines, tutorialSteps } from './lib/tutorial-steps';

const SCRIPT = 'tutorial-run';
const RERUN = 'bun run scripts/tutorial-run.ts --json';
const CWD_MARK = '__TUTORIAL_RUN_CWD__';

/**
 * The pages, in the order a reader takes them. Getting started scaffolds an app of its own, and so
 * does tutorial 1; tutorials 2–4 each start in the app the one before them left.
 */
export const TUTORIALS: readonly string[] = [
  'wiki/Getting-Started.md',
  'wiki/Tutorial-01-First-App.md',
  'wiki/Tutorial-02-First-Feature.md',
  'wiki/Tutorial-03-Auth-And-Admin.md',
  'wiki/Tutorial-04-Jobs-And-Realtime.md',
];

/**
 * A fresh machine's environment: the allowlist and NO service URL — a tutorial says it never needs
 * one locally — so `DATABASE_URL`, `NATS_URL`, `REDIS_URL` and `S3_ENDPOINT` never pass, and
 * neither does anything Bun loaded from the repo's `.env` (`NPM_TOKEN`).
 */
const freshMachine = (): Record<string, string> => strangerEnv(Bun.env, [], {});

export interface StepRun {
  readonly code: number | null;
  readonly output: string;
  /** The directory the fence left the shell in: the next fence starts there. */
  readonly cwd: string;
}

export type Execute = (command: string, cwd: string) => Promise<StepRun>;

/** How often a call to a restarting server is asked again, and how many times. */
const RESTART_POLL_MS = 500;
const RESTART_POLLS = 60;

/** `bunx create-ultimate <name> …` as this checkout's generator, with the app pointed at `packages/*`. */
export function fromCheckout(command: string, root: string): string {
  return command.replace(/\bbunx create-ultimate\b([^\n;&|]*)/g, (_whole, rest: string) => {
    const name = rest.split(/\s+/).find((arg) => arg !== '' && !arg.startsWith('-')) ?? 'myapp';
    const created = `"$PWD/${name}"`;
    return `bun "${root}/packages/create-ultimate/src/bin.ts"${rest} && ( app=${created}; cd "${root}" && bun scripts/scaffold-smoke-overrides.ts "$app" )`;
  });
}

const SERVES = /\bbun run dev\b/;

/**
 * `bun run dev` for a fence that has others after it. The log goes to a file, never this shell's
 * pipe, which the server would hold open for as long as it runs. The wait is bounded, and a server
 * that died or never got ready is stopped and its log printed: that is the page's failure to show.
 */
const SERVE_DEV = `serve_dev() {
  local log server; log="$(mktemp)"
  bun run dev >"$log" 2>&1 & server=$!
  for _ in $(seq 600); do
    if grep -q '^✓ dev ready' "$log"; then cat "$log"; rm "$log"; return 0; fi
    kill -0 "$server" 2>/dev/null || break
    sleep 0.2
  done
  kill "$server" 2>/dev/null || true
  cat "$log"; rm "$log"; return 1
}`;

/** The real shell: one `bash` per fence, its final directory read back through an EXIT trap. */
export const shellExecute =
  (root: string): Execute =>
  async (command, cwd) => {
    const script = [
      `trap 'printf "\\n${CWD_MARK}%s\\n" "$PWD"' EXIT`,
      'set -eo pipefail',
      SERVE_DEV,
      fromCheckout(command, root).replace(SERVES, 'serve_dev'),
    ].join('\n');
    const result = await run(['bash', '-c', script], {
      cwd,
      timeoutMs: LONG_RUN_TIMEOUT_MS,
      env: freshMachine(),
    });
    const marked = result.output.split('\n').findLast((line) => line.startsWith(CWD_MARK));
    return {
      code: result.code,
      output: result.output
        .split('\n')
        .filter((line) => !line.startsWith(CWD_MARK))
        .join('\n')
        .trimEnd(),
      cwd: marked === undefined ? cwd : marked.slice(CWD_MARK.length),
    };
  };

/** A diff fence, applied in the app the page is in. */
export async function editFile(edit: TutorialEdit, cwd: string): Promise<StepRun> {
  const file = Bun.file(join(cwd, edit.file));
  const refused = (output: string): StepRun => ({ code: 1, output, cwd });
  if (edit.file === '') return refused('the diff fence names no file: open it with `+++ b/<path>`');
  if (edit.hunks.length === 0) {
    return refused(`the diff fence for ${edit.file} has no @@ line, so it edits nothing: add one`);
  }
  if (!(await file.exists())) return refused(`the app has no ${edit.file}`);
  const edited = applyEdit(await file.text(), edit);
  if ('stoppedAt' in edited) {
    return refused(
      `${edit.file} does not hold the hunk's lines exactly once, first: ${edited.stoppedAt}`,
    );
  }
  await Bun.write(file, edited.text);
  return { code: 0, output: '', cwd };
}

/**
 * The printed line that came in the place of the page's: the one with the most of its words, and more
 * than its mark and one other. `undefined` where there is none. The last lines are no help: a command's
 * stderr is read after its stdout, and the gate writes its steps to the one and its verdict to the other.
 */
function inPlaceOf(shown: string, printed: readonly string[]): readonly string[] | undefined {
  const words = new Set(shown.split(/\s+/));
  const alike = (line: string): number =>
    [...new Set(line.split(/\s+/))].filter((word) => words.has(word)).length;
  const best = printed.toSorted((a, b) => alike(b) - alike(a))[0];
  return best === undefined || alike(best) < 3 ? undefined : [best];
}

/**
 * Why one run is not what its page says, or `undefined` when it is. The page is held to what was
 * printed; what is said of either is in CI's log, so the page's words are redacted there, and the
 * run's are taken from the whole output cut once: a credential that a line or a tail was cut out of is
 * not known for one.
 */
export function divergence(step: TutorialStep, ran: StepRun): string | undefined {
  const raw = summaryLines(ran.output);
  const missing = step.expected.filter((line) => !matchesSummary(line, raw));
  const output = redactedText(ran.output).trim();
  if (missing.length > 0) {
    const printed = summaryLines(output);
    // What went red says more than what came last: a gate goes on to its last step all the same.
    const red = printed.filter((line) => line.startsWith('✗'));
    const cause = /^[ \t]*cause:[ \t]*(\S.*)$/m.exec(output)?.[1]?.slice(0, 400);
    // Not one that is there for another line of the page.
    const met = step.expected.filter((line) => !missing.includes(line));
    const others = printed.filter(
      (line) => !met.some((other) => matchesSummary(redactedText(other), [line])),
    );
    const like = inPlaceOf(redactedText(missing[0] ?? ''), others);
    const lines = (red.length > 0 ? red.slice(0, 3) : (like ?? printed.slice(-3))).join(' | ');
    const shown = printed.length === 0 ? 'no ✓/✗ line' : lines;
    return `the page shows "${redactedText(missing[0] ?? '')}", and the run ended with ${String(ran.code)} and printed ${shown}${cause === undefined ? '' : `, its first cause: ${cause}`}`;
  }
  if (step.answer !== undefined && !matchesSummary(step.answer, [ran.output.trim()])) {
    return `the page shows it answering ${redactedText(step.answer)}, and it answered ${output || 'nothing'}`;
  }
  const failing = step.expected.some((line) => line.startsWith('✗'));
  if (ran.code !== 0 && !failing) {
    const tail = output.split('\n').slice(-3).join(' | ');
    return `it exited ${String(ran.code)} where the page shows it succeeding: ${tail}`;
  }
  return undefined;
}

export interface TutorialReport {
  readonly findings: readonly Finding[];
  readonly ran: number;
  readonly skipped: readonly string[];
}

/** Every page's steps in order, stopping at the first that diverges: the rest ran on its state. */
export async function runTutorials(
  pages: readonly { readonly path: string; readonly text: string }[],
  execute: Execute,
  start: string,
  pollMs = RESTART_POLL_MS,
): Promise<TutorialReport> {
  const steps = pages.flatMap((page) => tutorialSteps(page.path, page.text));
  if (steps.length === 0) {
    return {
      findings: [
        {
          code: 'X_CORPUS_UNSCANNED',
          cause: `no \`\`\`bash fence in ${TUTORIALS.join(', ')}, so ${SCRIPT} ran nothing and reported green`,
          fix: `${RERUN}   # run it from the repository root, and keep each tutorial's commands in \`\`\`bash fences`,
          at: TUTORIALS[0] ?? 'wiki/',
        },
      ],
      ran: 0,
      skipped: [],
    };
  }
  let cwd = start;
  let ran = 0;
  const skipped: string[] = [];
  // The app a fence left its server running in, and the page that did.
  let serving: { readonly cwd: string; readonly path: string } | undefined;
  const stopServer = async (): Promise<void> => {
    if (serving !== undefined) await execute('bunx x stop', serving.cwd);
    serving = undefined;
  };
  for (const step of steps) {
    const at = `${step.path}:${String(step.line)}`;
    if (serving !== undefined && serving.path !== step.path) await stopServer();
    if (step.skip !== undefined) {
      skipped.push(`${at} (${step.skip})`);
      continue;
    }
    const once = (): Promise<StepRun> =>
      step.edit === undefined ? execute(step.command, cwd) : editFile(step.edit, cwd);
    let result = await once();
    // A saved edit restarts `x dev` by itself. A reader waits for its ready line; a call made at
    // once meets a closed port or the code from before the edit, so it is asked again.
    if (serving !== undefined && step.answer !== undefined) {
      for (
        let poll = 0;
        poll < RESTART_POLLS && divergence(step, result) !== undefined;
        poll += 1
      ) {
        await Bun.sleep(pollMs);
        result = await once();
      }
    }
    ran += 1;
    if (SERVES.test(step.command) && result.code === 0) {
      serving = { cwd: result.cwd, path: step.path };
    }
    const why = divergence(step, result);
    if (why !== undefined) {
      const finding: Finding = {
        code: 'X_DOC_TUTORIAL_DIVERGED',
        cause: `${at} runs \`${redactedText(step.command).split('\n')[0] ?? ''}\`, and ${why} — the ${String(steps.length - ran - skipped.length)} step(s) after it were not run`,
        fix: `${RERUN}   # then edit ${at} and the text fence below it to what the run printed, or fix the generator or command that printed it`,
        at,
      };
      await stopServer();
      return { findings: [finding], ran, skipped };
    }
    cwd = result.cwd;
  }
  await stopServer();
  return { findings: [], ran, skipped };
}

/**
 * Stops the test services each app under `start` left up for its next gate: there is no next one, and
 * without the compose file nothing names the stack any more. By that file, whose `name:` is that app's
 * alone. Answers one line per stack that would not stop.
 */
export async function stopTestServices(
  start: string,
  execute: Execute,
): Promise<readonly string[]> {
  const left: string[] = [];
  for await (const file of new Bun.Glob(`*/${TEST_COMPOSE_PATH}`).scan({ cwd: start })) {
    const down = `docker compose -f ${quoteArg(file)} down --volumes`;
    const { code, output } = await execute(down, start);
    if (code === 0) continue;
    left.push(`${down} exited ${String(code)}: ${redactedText(output).trim().slice(-300)}`);
  }
  return left;
}

/** The run as either reader gets it: `left` is no finding, and a `--json` reader sees it all the same. */
export const tutorialResult = (outcome: TutorialReport, left: readonly string[]): ScriptResult => ({
  ok: outcome.findings.length === 0,
  script: SCRIPT,
  summary:
    outcome.findings.length === 0
      ? `Getting started and tutorials 1–4 ran as written: ${String(outcome.ran)} step(s), ${String(outcome.skipped.length)} marked no-run`
      : `a page diverged after ${String(outcome.ran)} step(s)`,
  findings: outcome.findings,
  lines: [
    ...outcome.skipped.map((one) => `  no-run   ${one}`),
    ...left.map((one) => `  still up ${one}`),
  ],
  data: { ran: outcome.ran, skipped: outcome.skipped, stillUp: left },
});

if (import.meta.main) {
  const args = parseScriptArgs(Bun.argv.slice(2));
  const root = repoRoot();
  const pages = await Promise.all(
    TUTORIALS.map(async (path) => ({ path, text: await Bun.file(join(root, path)).text() })),
  );
  const start = await mkdtemp(join(tmpdir(), 'tutorial-run-'));
  const execute = shellExecute(root);
  let left: readonly string[] = [];
  // Before the report: `report` exits the process, so a `finally` after it never runs.
  const outcome = await runTutorials(pages, execute, start).finally(async () => {
    left = await stopTestServices(start, execute);
    await rm(start, { recursive: true, force: true });
  });
  report(tutorialResult(outcome, left), args.json);
}
