// One step of `bun run preflight` run and answered: the command under its deadline and, when it is
// heavy, a reservation; its one JSON document read back; and a finding for a step that gave none.

import { withHeavy } from '../packages/cli/src/heavy';
import { LOCAL_CORE_CAP } from '../packages/cli/src/heavy-cores';
import { TEST_RUN_BASE_MB, TEST_WORKER_PEAK_MB } from '../packages/cli/src/heavy-weights';
import { quoteArg } from '../packages/cli/src/shell-quote';
import { redactedText } from '../packages/cli/src/verify-stalled-redact';
import type { Finding } from './lib/log';
import type { RunResult } from './lib/run';
import { run } from './lib/run';
import type { PreflightStep } from './preflight-plan';
import { cheapBatch } from './preflight-plan';

export type StepRunner = (
  command: readonly string[],
  options: { readonly cwd: string; readonly timeoutMs: number },
) => Promise<RunResult>;

export interface StepResult {
  readonly name: string;
  readonly ok: boolean;
  readonly ms: number;
  readonly findings: readonly Finding[];
  /** Beside the step's line: a cut unit's reading, or why it has none. */
  readonly note?: string;
}

const isFinding = (value: unknown): value is Finding =>
  typeof value === 'object' &&
  value !== null &&
  typeof Reflect.get(value, 'code') === 'string' &&
  typeof Reflect.get(value, 'cause') === 'string' &&
  typeof Reflect.get(value, 'fix') === 'string';

interface Verdict {
  readonly ok: boolean;
  readonly findings: Finding[];
}

const isDocument = (line: string): boolean => line.startsWith('{"ok":');

/** One line as a script's document, its verdict and the two fields a batch's line is matched by. */
function documentOf(line: string): (Verdict & { script: unknown; ms: unknown }) | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const ok: unknown = Reflect.get(parsed, 'ok');
    const findings: unknown = Reflect.get(parsed, 'findings');
    const data: unknown = Reflect.get(parsed, 'data');
    if (typeof ok !== 'boolean') return undefined;
    return {
      ok,
      findings: Array.isArray(findings) ? findings.filter(isFinding) : [],
      script: Reflect.get(parsed, 'script'),
      ms: typeof data === 'object' && data !== null ? Reflect.get(data, 'ms') : undefined,
    };
  } catch {
    return undefined;
  }
}

/** A script's one JSON document, found among whatever else its stderr said. */
export function scriptDocument(output: string): Verdict | undefined {
  const line = output.split('\n').find(isDocument);
  const document = line === undefined ? undefined : documentOf(line);
  return document === undefined ? undefined : { ok: document.ok, findings: document.findings };
}

/** Failing cases a finding names; the rest are counted. */
const NAMED_FAILURES = 5;

/** The cases a `bun test` run reports as failed, once each: `--rerun-each` reports each run's. */
const failedCases = (output: string): readonly string[] => [
  ...new Set(
    [...output.matchAll(/^\(fail\) (.+?)(?: \[[\d.]+m?s\])?$/gm)].map((match) => match[1] ?? ''),
  ),
];

/** What a script's document did not say: it gave none, or one that its exit goes against. */
const verdictOf = (output: string): string => {
  const document = scriptDocument(output);
  if (document === undefined) return 'with no verdict document';
  return document.ok ? 'after a green verdict' : 'with a red verdict that names nothing';
};

/** A step that answered no document still answers: a finding with nowhere to point, so it counts. */
const silent = (step: PreflightStep, result: RunResult): Finding => {
  // Whole, before a line or a name is taken from it: a finding is pasted where others read it.
  const output = redactedText(result.output);
  const said = output.trim().split('\n').slice(-3).join(' / ').slice(0, 300) || '(nothing)';
  const fix = quoteArg(step.command.filter((word) => word !== '--json'));
  // One literal per code: the declaration scan reads `code: '…'`, never a ternary's branches.
  if (result.timedOut) {
    const cause = `${step.name} did not finish within ${String(step.timeoutMs)} ms and was killed; the last it printed: ${said}`;
    return { code: 'X_SPAWN_TIMED_OUT', cause, fix };
  }
  const failed = step.kind === 'test' ? failedCases(output) : [];
  const more = failed.length - NAMED_FAILURES;
  const cases = `${failed.slice(0, NAMED_FAILURES).join('; ')}${more > 0 ? ` … and ${String(more)} more` : ''}`;
  const why = failed.length === 0 ? ` ${verdictOf(result.output)}: ${said}` : `: ${cases}`;
  const cause = `${step.name} exited ${String(result.code)}${why}`;
  return { code: 'X_PREFLIGHT_STEP_FAILED', cause, fix };
};

/**
 * What a heavy step reserves. A script starts its whole width whatever is granted, so it waits for all
 * of it: a coverage part takes 4,674 MB, where a hold of 1,984 was enough to start it. A `bun test` is
 * one process, and may start on less.
 */
export const reservationOf = (step: Pick<PreflightStep, 'kind'>) => ({
  unitMb: TEST_WORKER_PEAK_MB,
  baseMb: TEST_RUN_BASE_MB,
  units: LOCAL_CORE_CAP,
  minUnits: step.kind === 'test' ? 1 : LOCAL_CORE_CAP,
});

export async function runStep(
  root: string,
  step: PreflightStep,
  runner: StepRunner = run,
): Promise<StepResult> {
  const { timeoutMs } = step;
  // A heavy step is one reservation; the coverage gate it starts inherits it instead of queueing.
  const result = step.heavy
    ? await withHeavy(
        {
          label: `preflight ${step.name}`,
          cwd: root,
          env: Bun.env,
          ...reservationOf(step),
        },
        (child) =>
          runner(step.command, {
            cwd: root,
            timeoutMs,
            // `run` takes a whole environment, so the hold is laid over this process's.
            ...(Object.keys(child.env).length === 0 && child.fds.length === 0
              ? {}
              : { env: { ...Bun.env, ...child.env }, inheritFds: child.fds }),
          }),
      )
    : await runner(step.command, { cwd: root, timeoutMs });
  if (step.kind === 'test') {
    return {
      name: step.name,
      ok: result.ok,
      ms: result.durationMs,
      findings: result.ok ? [] : [silent(step, result)],
    };
  }
  // One that printed its verdict and then hung was killed: what it still did, nobody saw.
  const document = result.timedOut ? undefined : scriptDocument(result.output);
  if (document === undefined) {
    return { name: step.name, ok: false, ms: result.durationMs, findings: [silent(step, result)] };
  }
  // Green is both: the verdict, and a process that ended as one that has it.
  const ok = document.ok && result.ok;
  const told = document.ok ? ok : document.findings.length > 0;
  const findings = told ? document.findings : [...document.findings, silent(step, result)];
  return { name: step.name, ok, ms: result.durationMs, findings };
}

/** Steps run alone at a time, when the batch did not answer for them. */
const ALONE_AT_ONCE = 4;

/**
 * The cheap ratchets, answered by one process that reads the tree once. A step it gave no verdict
 * for (a crash, a module mid-edit, a kill, a red with no finding) is run alone, as every one of them
 * used to be: the batch saves time and is never the reason a check did not run. All of them are, when
 * it ended with an error that neither a red verdict nor a missing one explains. Told in plan order.
 */
export async function runCheap(
  root: string,
  steps: readonly PreflightStep[],
  runner: StepRunner = run,
  settle: (result: StepResult) => StepResult = (result) => result,
): Promise<readonly StepResult[]> {
  const batch = cheapBatch(steps.map((step) => step.name));
  const { ok: ended, output } = await runner(batch.command, {
    cwd: root,
    timeoutMs: batch.timeoutMs,
  });
  const printed = output.split('\n').filter(isDocument).map(documentOf);
  const greenAll = steps.every(({ name }) => printed.some((one) => one?.script === name && one.ok));
  const documents = greenAll && !ended ? [] : printed;
  const inBatch = ({ name }: PreflightStep): StepResult | undefined => {
    const found = documents.find((document) => document?.script === name);
    if (found === undefined || (!found.ok && found.findings.length === 0)) return undefined;
    const { ok, findings, ms } = found;
    return { name, ok, ms: typeof ms === 'number' ? ms : 0, findings };
  };
  const missing = steps.filter((step) => inBatch(step) === undefined);
  const alone = new Map<PreflightStep, Promise<StepResult>>();
  const results: StepResult[] = [];
  for (const step of steps) {
    if (missing.includes(step) && !alone.has(step)) {
      const group = missing.slice(alone.size, alone.size + ALONE_AT_ONCE);
      for (const one of group) alone.set(one, runStep(root, one, runner));
      // The whole group before the next one starts, whichever of them is told first.
      await Promise.all(alone.values());
    }
    results.push(settle(inBatch(step) ?? (await (alone.get(step) ?? runStep(root, step, runner)))));
  }
  return results;
}
