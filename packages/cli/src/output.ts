// One data shape, two renderers. Every command returns a `CommandResult`; the human renderer
// and the JSON renderer are projections of it, so `--json` can never drift from the terminal
// output (axiom 4). The human renderer owns the canonical 3-line error format.

import { errorDocsUrl, renderThrowable, singleLine, stringField } from '@ultimat3/core';
import type { JsonValue } from '@ultimat3/schema';
import { faultPlace, syntaxErrorFinding, unresolvedImportFinding } from './app-load-unresolved';
import { msg } from './messages';
import {
  causeWithCount,
  findingsForReader,
  type ReaderOptions,
  warningForReader,
} from './output-findings';
import type { TestCounts } from './test-counts';

/** What opens a step's warning that is a tenant leak: printed in full on a green run, never counted. */
export const LEAK_WARNING = 'LEAK ';

/**
 * The warnings a count must not stand for: one tenant's data another was shown, and a schema dump the
 * run itself put right, so that the `--verbose` rerun the count asks for finds nothing to say.
 * A contract self-comparison also needs its repair visible before anybody trusts the green verdict.
 */
const SAID_WHOLE = new RegExp(
  `^(?:${LEAK_WARNING}|X_SCHEMA_DUMP_DRIFT |X_MANIFEST_BREAKING was not judged: contract-diff self-comparison:)`,
);

/** One shard's share of one step's corpus — what `x verify merge` checks the parts against. */
export interface ShardFacts {
  readonly index: number;
  readonly total: number;
  /** sha256 of the step's WHOLE sorted file list: every shard of one split carries the same one. */
  readonly corpusHash: string;
  /** The files this shard ran. */
  readonly files: readonly string[];
}

export interface Finding {
  readonly code: string;
  readonly cause: string;
  readonly fix: string;
  readonly docs?: string;
  /**
   * Optional locator: a path an agent can OPEN — a source file (its path from the repo root) or
   * a table. A gate step name, a route URL, or any other identifier that is not a file is NOT
   * here: it belongs on `meta` (e.g. `meta.step`), and the renderer prints it in the head where
   * `ci-log` can recover it. Set iff the finding is about a file the author can edit.
   */
  readonly at?: string;
  /**
   * The source line at fault and a caret under the column, one entry per printed line. Set where
   * the reader would otherwise open the file to learn what `cause` means: a module that does not
   * parse. Printed after the block, never inside it — `ci-log` reads code, cause and fix adjacent.
   */
  readonly frame?: readonly string[];
  /**
   * Where the finding's TEXT came from, when not from this process. `'ci-log'` is `x ci` reading
   * a finding back out of a CI log that anyone who can push a branch writes: its `fix` is the
   * log's instruction, never this CLI's, and is never rewritten into a runnable one. The value
   * stays the clean text — the provenance is this field, `meta.job`, and the `[from=ci-log …]`
   * marker `renderFinding` prints on the head; never markup inside `fix`.
   */
  readonly source?: 'ci-log';
  /**
   * Structured facts behind `cause`, for a `--json` reader that would otherwise parse the sentence:
   * `X_VERIFY_STEP_TIMEOUT` carries the processes it killed and the files still in flight. Never
   * the only home of a fact — the human render prints `cause` and `fix`, and both already say it.
   */
  readonly meta?: { readonly [key: string]: JsonValue };
}

/** One test file of a run and how long Bun took over it (`test-timings.ts` measures it). */
export interface SlowFile {
  readonly file: string;
  readonly ms: number;
}

/** How many of a step's slowest files the human line names; `--json` carries all it has. */
export const SLOWEST_SHOWN = 3;

/** Whether a `live` step's test services answered (`StepResult.services`). */
export type TestServicesState = 'reached' | 'unavailable';

export interface StepResult {
  readonly name: string;
  readonly ok: boolean;
  readonly durationMs: number;
  readonly skipped?: boolean;
  readonly findings: readonly Finding[];
  /**
   * Captured stdout/stderr, for a reader working out what a step DID — carried by both renderers
   * on failure or with `--verbose`, and by neither on a quiet green run. Never the home of a fact:
   * a number a passing step must report by default goes in `CommandResult.data` (the `unit` step's
   * coverage is `data.coverage.unit`), where `--json` and the terminal both always have it.
   */
  readonly output?: string;
  /**
   * Advice that does not fail the step — a file inside `filesize`'s band below the ceiling. Unlike
   * `output`, carried by both renderers on a PASS too: advice a green run hides reaches nobody
   * until it has become the failure it warns about. One line of text per warning.
   */
  readonly warnings?: readonly string[];
  /**
   * How many test files never ran to their end: a `process.exit(0)` cut the run short, or bun loaded
   * fewer files than it was handed. Set on a green step too, whose warnings are then printed whole,
   * and the run's last line opens with it. Absent at 0.
   */
  readonly neverRan?: number;
  /** Worker processes the step used; `1` means it ran serially. Absent for a non-test step. */
  readonly workers?: number;
  /** Why the width is what it is — `4 workers (budget 4.0 GB)`. */
  readonly widthReason?: string;
  /**
   * A test step's slowest files, slowest first — where its time went, on a pass too: a suite that
   * grew a 20 s file is a slower gate for everyone, and nothing else said which file it was.
   */
  readonly slowest?: readonly SlowFile[];
  /** Under `x verify --shard`: this step's slice of its corpus. */
  readonly shard?: ShardFacts;
  /**
   * What the step's suite executed. Absent for a step that spawned no test process, which is NOT
   * the same state as `{ ran: 0 }` — a step with no suite and a suite whose every test skipped
   * itself both report `skipped`, and this is the only thing that tells a reader which one it is
   * looking at (#434).
   */
  readonly tests?: TestCounts;
  /**
   * The test services a `live` step needed, as the gate found them: `reached` (already up, found or
   * started) or `unavailable` (the suites skipped). Absent for every other step. Carried into a
   * part so `x verify merge` judges a skip as the run that made it saw its database.
   */
  readonly services?: TestServicesState;
  /**
   * `boundaries` only: the guard findings `guards/shipped.json`'s allow rows excused, 0 included —
   * an exception is a decision, and a count that moves is how a reviewer sees it moved.
   */
  readonly allowed?: number;
}

// `@ultimat3/schema`'s one declaration, re-exported for this package's callers — never restated.
export type { JsonValue };

export interface CommandResult {
  readonly ok: boolean;
  readonly command: string;
  /** One line, already localized through `msg()`. */
  readonly summary: string;
  readonly steps?: readonly StepResult[];
  readonly findings?: readonly Finding[];
  readonly data?: JsonValue;
  /** Extra human-only lines (tables, file lists). Never carries data JSON does not have. */
  readonly lines?: readonly string[];
  readonly exitCode?: number;
  /**
   * A long-running command's "still running" handle: `dispatch` renders the result — the command
   * has already reported that it is up — and then awaits this before the process exits. Neither
   * renderer carries it, because it is behaviour rather than a fact, and a fact only one of them
   * could show is how the two drift.
   */
  readonly hold?: () => Promise<void>;
  /**
   * Which fd this result is written to. `stdout` for every command, absent included — and
   * `stderr` for the one case where fd 1 is not the command's to write on: `x mcp serve
   * --transport stdio`, whose stdout carries JSON-RPC frames, and where the `✓ mcp stdio serving
   * 18 tools` line printed after the loop exits is a malformed frame to whatever is reading.
   *
   * Behaviour, not a fact, exactly like `hold` above — so NEITHER renderer carries it. It says
   * where a rendered line goes, and a payload that also claimed it would be a second answer to a
   * question `dispatch` has already answered by choosing the sink.
   */
  readonly stream?: 'stdout' | 'stderr';
}

export interface UltimateErrorShape {
  readonly code: string;
  readonly cause: string;
  readonly fix: string;
  readonly docs?: string;
  readonly message: string;
}

/**
 * Structural check, deliberately not `instanceof`: an error may cross a subprocess or worker
 * boundary and arrive as a plain object, and the renderer must still produce the fix line.
 *
 * Every field goes through core's `stringField`, because the value is a caught throwable and the
 * probe itself is a property read: a getter that throws, or a `Proxy` trapping `get`, raised HERE
 * — one line before the total renderer below, in the function whose whole job is deciding what the
 * terminal shows.
 */
export function isUltimateErrorShape(value: unknown): value is UltimateErrorShape {
  return (
    stringField(value, 'code')?.startsWith('X_') === true &&
    stringField(value, 'cause') !== undefined &&
    stringField(value, 'fix') !== undefined
  );
}

/** `root` is what `at` is relative to: the directory the reader's command ran in, or the app's. */
export function findingFrom(value: unknown, root: string = process.cwd()): Finding {
  // Read once and carry the values, rather than narrowing and reading the same properties again:
  // a getter is a function, and nothing promises it answers the same way twice.
  const code = stringField(value, 'code');
  const cause = stringField(value, 'cause');
  const fix = stringField(value, 'fix');
  if (code?.startsWith('X_') === true && cause !== undefined && fix !== undefined) {
    const docs = stringField(value, 'docs');
    return {
      code,
      cause,
      fix,
      ...(docs === undefined ? {} : { docs }),
      ...faultPlace(value, root),
    };
  }
  // An import that will not resolve, on a path outside the app scan: `bun add`, not `x doctor`.
  // One whose source does not parse: the file and the line, which `renderThrowable` never reads.
  const unlinked = unresolvedImportFinding(value, root) ?? syntaxErrorFinding(value, root);
  if (unlinked !== undefined) return unlinked;
  // This is the LAST renderer between a thrown value and the terminal: a hostile `toString`, a
  // throwing `message` getter or a trapped `instanceof` here loses the whole report, not one line
  // of it. `renderThrowable` is total on all three.
  return {
    code: 'X_CLI_UNEXPECTED',
    cause: renderThrowable(value),
    fix: 'x doctor --json',
    docs: errorDocsUrl('X_CLI_UNEXPECTED'),
  };
}

const summaryOf = (value: UltimateErrorShape): string =>
  value.message.length > 0 && value.message !== value.code ? value.message : '';

/**
 * The 3-line contract format. Identical bytes in the terminal, the browser overlay and CI logs:
 *
 * ```
 * X_DB_DRIFT: schema differs from migrations
 *   cause: table "posts" has column "publish_at" not present in any migration
 *   fix:   x db gen "add publish_at"
 * ```
 */
export function renderFinding(finding: Finding, indent = ''): string {
  // Every field through `singleLine`: this is the format's only renderer for the terminal and CI
  // logs, and a `cause` carrying a newline would print a line a reader takes for a real finding.
  const code = singleLine(finding.code);
  // The path-style locator (`at`) keeps its parenthesised form: `CODE (path)`. A non-path locator
  // — today only `meta.step`, the gate step name — is printed AFTER, bracketed and keyed
  // (`[step=lint]`), so `ci-log`'s existing `LOCATOR = /\(([^()]+)\)$/` still means `at` and a
  // matching step regex can recover it without colliding. Either side may be absent; when BOTH
  // are absent the head is the bare `CODE` it always was.
  const stepValue =
    typeof finding.meta === 'object' && finding.meta !== null && !Array.isArray(finding.meta)
      ? (finding.meta as { readonly [key: string]: JsonValue })['step']
      : undefined;
  const stepLabel = typeof stepValue === 'string' ? ` [step=${singleLine(stepValue)}]` : '';
  const pathLabel = finding.at === undefined ? '' : ` (${singleLine(finding.at)})`;
  const head = `${code}${pathLabel}${stepLabel}${fromLabel(finding)}`;
  const lines = [
    `${indent}${head}`,
    `${indent}  cause: ${singleLine(finding.cause)}`,
    `${indent}  fix:   ${singleLine(finding.fix)}`,
  ];
  if (finding.docs !== undefined) lines.push(`${indent}  docs:  ${singleLine(finding.docs)}`);
  for (const line of finding.frame ?? []) lines.push(`${indent}  ${singleLine(line)}`);
  return lines.join('\n');
}

/**
 * The provenance marker for a finding read out of a CI log, printed LAST on the head so the
 * human render still says which findings came from outside (`x ci`) while `fix` stays the clean
 * command. Brackets in a job name become parentheses: the marker must stay one bracketed token,
 * and `ci-log`'s `LOCATOR` stands aside for exactly that token.
 */
function fromLabel(finding: Finding): string {
  if (finding.source !== 'ci-log') return '';
  const job = finding.meta?.['job'];
  const named =
    typeof job === 'string' && job !== ''
      ? ` ${singleLine(job).replaceAll('[', '(').replaceAll(']', ')')}`
      : '';
  return ` [from=ci-log${named}]`;
}

/** Same format, but titled with the error's own summary line when it has one. */
export function renderUltimateError(error: UltimateErrorShape, indent = ''): string {
  const summary = summaryOf(error);
  const head = summary === '' ? error.code : `${error.code}: ${summary}`;
  const docs = error.docs;
  const finding: Finding =
    docs === undefined
      ? { code: head, cause: error.cause, fix: error.fix }
      : { code: head, cause: error.cause, fix: error.fix, docs };
  return renderFinding(finding, indent);
}

/** `16.8s`, or `840ms` under a second: a slow file's duration as a reader scans it. */
const seconds = (ms: number): string =>
  ms < 1000 ? `${String(Math.round(ms))}ms` : `${(ms / 1000).toFixed(1)}s`;

const mark = (step: StepResult): string => {
  if (step.skipped === true) return '-';
  return step.ok ? '✓' : '✗';
};

/**
 * How the step was run, when that is a fact about the step rather than about the machine. A gate
 * that silently went parallel is a gate whose failures a reader would blame on flakiness, so a
 * serial step says so and a parallel one names its width.
 */
const width = (step: StepResult): string => {
  if (step.workers === undefined || step.skipped === true) return '';
  if (step.widthReason !== undefined) return `  ${singleLine(step.widthReason)}`;
  return `  ${step.workers === 1 ? msg('cli.verify.serial') : msg('cli.verify.workers', { workers: step.workers })}`;
};

/** `boundaries`' allow count, 0 included: said on the terminal line as `--json` carries it. */
const allowed = (step: StepResult): string =>
  step.allowed === undefined ? '' : `  ${msg('cli.verify.allowed', { count: step.allowed })}`;

/**
 * Why a step is a dash, when the step itself can say. `- roadmap` is "there is nothing here to
 * check"; a step that spawned a suite and executed none of it is a different state, which is what
 * issue #434 reported as a green check — so a step carrying counts always says which it is, in one
 * of the two shapes its counts can take. The reason each test skipped lives in that test's own
 * NAME — `bun test` prints only the counts — so the line points at the suite and `x test <type>`
 * is what prints the names.
 */
const why = (step: StepResult): string => {
  const tests = step.tests;
  if (step.skipped !== true || tests === undefined) return '';
  if (tests.skipped === 0) return `  ${msg('cli.verify.ranNothing')}`;
  return `  ${msg('cli.verify.allSkipped', { skipped: tests.skipped })}`;
};

/** The one rule for a step's captured output, so the two renderers cannot answer differently. */
const showsOutput = (step: StepResult, verbose: boolean): boolean =>
  step.output !== undefined && step.output.length > 0 && (verbose || !step.ok);

export function renderHuman(
  result: CommandResult,
  verbose = false,
  reader: ReaderOptions = {},
): string {
  const out: string[] = [];
  for (const step of result.steps ?? []) {
    out.push(
      `  ${mark(step)} ${step.name.padEnd(18)} ${step.durationMs}ms${width(step)}${allowed(step)}${why(step)}`,
    );
    for (const finding of findingsForReader(step.findings, reader)) {
      out.push(renderFinding({ ...finding, cause: causeWithCount(finding) }, '      '));
    }
    // Escaped like every other line text reaches fd 1 through: a warning names a file path. A
    // green terminal run shows the count, not the list: `filesize`'s band alone is ~150 lines,
    // and a wall of advice on every run is read by nobody. `--json` always carries the list.
    const slowest = (step.slowest ?? []).slice(0, SLOWEST_SHOWN);
    if (slowest.length > 0) {
      const files = slowest
        .map((slow) => `${singleLine(slow.file)} ${seconds(slow.ms)}`)
        .join(' · ');
      out.push(`      ${msg('cli.verify.slowest', { files })}`);
    }
    const warnings = (step.warnings ?? []).map((warning) => warningForReader(warning, reader));
    // A step whose files never ran is not advice: a count there is a green gate nobody reads.
    if (verbose || step.neverRan !== undefined) {
      for (const warning of warnings) out.push(`      ! ${singleLine(warning)}`);
    } else {
      const whole = warnings.filter((warning) => SAID_WHOLE.test(warning));
      for (const one of whole) out.push(`      ! ${singleLine(one)}`);
      const rest = warnings.length - whole.length;
      if (rest > 0) out.push(`      ! ${msg('cli.verify.warnings', { count: rest })}`);
    }
    // NOT escaped, and that is the one exception: `output` is this process's own captured
    // subprocess stdout — `bun test`'s colour is the reason a human reads it at all, and it is
    // already split on its real newlines rather than carrying them inside one entry.
    if (showsOutput(step, verbose)) {
      for (const line of (step.output ?? '').trimEnd().split('\n')) out.push(`      | ${line}`);
    }
  }
  // Every free-text line through the SAME `singleLine` the 3-line format runs, because this is
  // where text the CLI did not write reaches fd 1: a GitHub review body (`x pr`), a CI log tail
  // (`x ci`), a page's own console (`x shot`). It was emitted verbatim, so an ESC byte in a PR
  // comment retitled the window and cleared the screen, and a newline in one entry printed a
  // second line a reader — or the agent this command exists for — takes for the renderer's own.
  for (const line of result.lines ?? []) out.push(singleLine(line));
  for (const finding of findingsForReader(result.findings ?? [], reader)) {
    out.push(renderFinding({ ...finding, cause: causeWithCount(finding) }, '  '));
  }
  // The summary is foreign too: `cli.shot.threw` interpolates a page's own error message.
  out.push(`${result.ok ? '✓' : '✗'} ${singleLine(result.summary)}`);
  return out.join('\n');
}

export function renderJson(
  result: CommandResult,
  verbose = false,
  reader: ReaderOptions = {},
): string {
  const steps = (result.steps ?? []).map((step) => ({
    name: step.name,
    ok: step.ok,
    durationMs: step.durationMs,
    skipped: step.skipped === true,
    findings: findingsForReader(step.findings, reader),
    // Never gated on `ok` or `--verbose`, unlike `output` below: see `StepResult.warnings`.
    ...(step.warnings === undefined || step.warnings.length === 0
      ? {}
      : { warnings: step.warnings.map((warning) => warningForReader(warning, reader)) }),
    ...(step.neverRan === undefined ? {} : { neverRan: step.neverRan }),
    ...(step.workers === undefined ? {} : { workers: step.workers }),
    ...(step.widthReason === undefined ? {} : { widthReason: step.widthReason }),
    ...(step.slowest === undefined || step.slowest.length === 0
      ? {}
      : { slowest: step.slowest.map((slow) => ({ file: slow.file, ms: slow.ms })) }),
    ...(step.shard === undefined
      ? {}
      : {
          shard: {
            index: step.shard.index,
            total: step.shard.total,
            corpusHash: step.shard.corpusHash,
            files: [...step.shard.files],
          },
        }),
    // The counts the human line's `why()` renders, as numbers: a `--json` reader deciding whether
    // a skipped lane is missing a suite or missing a prerequisite needs the same fact CI's log has.
    ...(step.tests === undefined ? {} : { tests: step.tests }),
    // What a `live` step's database was: `x verify merge` reads it from the part to judge skips.
    ...(step.services === undefined ? {} : { services: step.services }),
    ...(step.allowed === undefined ? {} : { allowed: step.allowed }),
    // A FAILED step carries its captured stdout, exactly as the human renderer prints it. CI runs
    // `--json`, and without this the log said only "one or more unit tests failed" with a generic
    // fix line — the failing test's name and its assertion diff existed and were thrown away, so
    // the only way to learn what broke was to re-run it somewhere else. CI output is a prompt:
    // whoever reads it next, agent or human, must be able to act without reproducing first.
    // Success stays quiet so a green run is not a wall of text — unless `--verbose` asked, which
    // is the same opt-in the terminal honours: a green step's output used to be reachable from the
    // human render and from nowhere under `--json`.
    ...(showsOutput(step, verbose) ? { output: step.output } : {}),
  }));
  const payload = {
    ok: result.ok,
    command: result.command,
    summary: result.summary,
    ...(result.steps === undefined ? {} : { steps }),
    ...(result.findings === undefined
      ? {}
      : { findings: findingsForReader(result.findings, reader) }),
    ...(result.data === undefined ? {} : { data: result.data }),
  };
  return JSON.stringify(payload);
}

export function render(
  result: CommandResult,
  json: boolean,
  verbose = false,
  reader: ReaderOptions = {},
): string {
  return json ? renderJson(result, verbose, reader) : renderHuman(result, verbose, reader);
}

export function exitCodeFor(result: CommandResult): number {
  if (result.exitCode !== undefined) return result.exitCode;
  return result.ok ? 0 : 1;
}
