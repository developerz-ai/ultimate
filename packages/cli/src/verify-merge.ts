// `x verify merge <part.json…>`: n CI jobs' `x verify --only … [--shard i/n] --json` documents
// back into ONE gate verdict. Green only when the parts are provably the whole gate:
//
// - every step of `VERIFY_STEP_NAMES` reported by exactly one part — or, for a sharded step, by
//   shards 1..n exactly once each, all counting the same corpus (`corpusHash`);
// - the zero-tests floor applied to the SUMMED counts of a sharded step, which each shard deferred;
// - any gap is a named `X_VERIFY_MERGE_INCOMPLETE` finding, never a silent pass.
//
// - an app's coverage floor judged HERE for a sharded `unit` step: one shard's slice cannot hold a
//   floor, so each hands its facts over in its document and the fold is judged once.
//
// The merged document is a gate run (no `notAGateRun`), because the question it answers — did
// every step run, over the whole tree, and pass — is the gate's question.

// why: Bun ships no synchronous existence check and no path-join primitive.
import { existsSync } from 'node:fs';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import {
  APP_CONFIG_FILE,
  errorDocsUrl,
  isJsonObject,
  renderThrowable,
  UltimateError,
} from '@ultimat3/core';
import { judgeCoverage } from './coverage-floor';
import type { CoverageMap } from './coverage-lcov';
import { decodeCoverage, mergeCoverage } from './coverage-lcov';
import { msg } from './messages';
import type { CommandResult, Finding, StepResult } from './output';
import type { TestCounts } from './test-counts';
import { deferredBrowserFinding } from './verify-e2e';
import type { VerifyFloor } from './verify-floor';
import { floorRequires, skippedSuiteFinding } from './verify-floor';
import { foldSkipReasons, readPartSkipReasons } from './verify-merge-skips';
import type { PartStep } from './verify-part-step';
import { readPartStep } from './verify-part-step';
import { corpusHash } from './verify-shard';
import { judgeSkips } from './verify-skip-ceiling';
import { ranNothingReason, skipLines } from './verify-skip-reason';
import type { CoverageNumbers } from './verify-step';
import { GATE_COMMAND, VERIFY_STEP_NAMES } from './verify-step';
import { isStrict, judgeUnrun, skipWhy } from './verify-strict';
import { verifySummary } from './verify-summary';

/**
 * A part handed to `x verify merge` that is not an `x verify --json` document. `command` is the
 * entry that raised it — `bun run verify` at the framework root, where `x verify` answers
 * `X_NOT_IN_APP` — so the `fix:` runs where it was raised.
 */
export class VerifyMergeInputError extends UltimateError {
  constructor(input: { file: string; reason: string; sourceError?: unknown; command?: string }) {
    const command = input.command ?? GATE_COMMAND;
    super({
      code: 'X_VERIFY_MERGE_INPUT',
      cause: `${command} merge: ${input.file} ${input.reason}`,
      fix: `${command} --only unit --json > part.json   # one document per part, the last line of stdout`,
      ...(input.sourceError === undefined ? {} : { sourceError: input.sourceError }),
    });
  }
}

export interface VerifyPart {
  readonly file: string;
  readonly durationMs: number;
  readonly steps: readonly PartStep[];
  /** step → what this part's slice of it covered and did not judge (`data.coverage.<step>.facts`). */
  readonly coverage?: Readonly<Record<string, CoverageMap>>;
  /** step → why it ran no check in this part (`data.skipReasons`). */
  readonly skipReasons?: Readonly<Record<string, string>>;
}

/** What a step earns from the parts TOGETHER, which no one part could say. */
export type MergeRiders = Readonly<
  Record<
    string,
    {
      readonly findings: readonly Finding[];
      readonly output?: string;
      /** The numbers of the whole step: `data.coverage.<step>`, as a run that was not split has them. */
      readonly measured?: CoverageNumbers;
    }
  >
>;

export interface MergeOptions {
  /** The gate as invoked here, for the `fix:` of a gap. */
  readonly command?: string;
  readonly riders?: MergeRiders;
}

/**
 * The LAST non-empty line, and only it: an app's own wrapper script (an older scaffold's
 * `bin/check --json`) prints the build's document and then the gate's. Never "the last line that parses" — a part whose tail is not the gate's document is
 * a truncated or appended upload, and falling back to an earlier line would believe it.
 */
export function parsePart(file: string, text: string, command: string = GATE_COMMAND): VerifyPart {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) throw new VerifyMergeInputError({ file, reason: 'is empty', command });
  let doc: unknown;
  try {
    doc = JSON.parse(lines[lines.length - 1] as string);
  } catch (error) {
    throw new VerifyMergeInputError({
      file,
      reason: `does not end in a JSON document (${renderThrowable(error)})`,
      sourceError: error,
      command,
    });
  }
  if (!isJsonObject(doc) || doc['command'] !== 'verify' || !Array.isArray(doc['steps'])) {
    throw new VerifyMergeInputError({
      file,
      reason: 'is not an x verify --json document (no "command": "verify" with "steps")',
      command,
    });
  }
  const data = isJsonObject(doc['data']) ? doc['data'] : {};
  const steps: PartStep[] = [];
  for (const raw of doc['steps'] as unknown[]) {
    const step = readPartStep(raw);
    if (typeof step === 'string') throw new VerifyMergeInputError({ file, reason: step, command });
    steps.push(step);
  }
  const coverage = new Map<string, CoverageMap>();
  for (const [step, entry] of Object.entries(
    isJsonObject(data['coverage']) ? data['coverage'] : {},
  )) {
    // A part that judged its own floor carries numbers, not facts: nothing here to fold.
    if (!isJsonObject(entry) || !('facts' in entry)) continue;
    const map = decodeCoverage(entry['facts']);
    if (map === undefined) {
      throw new VerifyMergeInputError({
        file,
        reason: `carries coverage for "${step}" that is not a coverage map`,
        command,
      });
    }
    coverage.set(step, map);
  }
  const skipReasons = readPartSkipReasons(data);
  return {
    file,
    durationMs: typeof data['durationMs'] === 'number' ? data['durationMs'] : 0,
    steps,
    ...(coverage.size === 0 ? {} : { coverage: Object.fromEntries(coverage) }),
    ...(skipReasons === undefined ? {} : { skipReasons }),
  };
}

/**
 * A gap finding, with a fix spelled for the entry that raised it. The second positional is the
 * gate `step` name the merge is naming — matching `X_VERIFY_STEP_TIMEOUT`'s precedent at
 * `verify-stalled.ts:180-197`, where a timeout finding carries the step name in `meta.step`,
 * never in `at` (which is, repo-wide, a path an agent can open — `output.ts:24-25`).
 */
type Gap = (cause: string, step: string, at?: string) => Finding;

/**
 * The gap kinds a merge can find. `present` is a document that arrived and disagrees with the
 * others; `absent` is one that never arrived at all — GitHub failing to acquire a hosted runner
 * leaves the job `cancelled` with no steps and no upload, and "missing shard 2/3" alone read as a
 * shard that ran and died. The two are fixed differently: the first is debugged, the second re-run.
 */
interface Gaps {
  readonly present: Gap;
  readonly absent: Gap;
}

/** Said of every absent gap, so it can never be mistaken for a failure the part reported. */
const NEVER_ARRIVED =
  'its result never arrived — its CI job never ran or never uploaded (cancelled before a step, or no runner acquired); this is not a failure it reported';

const gapsFor = (command: string): Gaps => {
  const finding =
    (fix: string): Gap =>
    (cause, step, at) => {
      const meta: { readonly step: string } = { step };
      return {
        code: 'X_VERIFY_MERGE_INCOMPLETE',
        cause,
        fix,
        docs: errorDocsUrl('X_VERIFY_MERGE_INCOMPLETE'),
        ...(at === undefined ? {} : { at }),
        meta,
      };
    };
  return {
    present: finding(
      `${command} merge parts/*.json --json   # after every CI job uploaded its part`,
    ),
    // The merge is still what proves the gate whole; what it waits on is a re-run, not a fix.
    absent: finding(
      `${command} merge parts/*.json --json   # after re-running the job that never reported: gh run rerun <run-id> --failed`,
    ),
  };
};

/** The step every part's coverage facts belong to. */
const COVERED_STEP = 'unit';

/**
 * An app's coverage floor over a SHARDED `unit` step, judged once on the fold of every shard —
 * the finding no shard could raise alone. Nothing when the step was not split (the whole run
 * judged itself), when a shard is red (a failed slice wrote no lcov, and its own finding is the
 * one to read) or never arrived (that gap is the finding; the number of a part of the suite would
 * blame the tests), or outside an app. Shards that did arrive and carry no facts at all fold to an
 * empty map, which is 0% and a red gate: a split can never skip the floor by saying nothing.
 */
export async function coverageRiders(
  parts: readonly VerifyPart[],
  root: string,
  floor: VerifyFloor | undefined,
): Promise<MergeRiders> {
  if (!existsSync(join(root, APP_CONFIG_FILE))) return {};
  const shards = parts.flatMap((part) =>
    part.steps
      .filter((step) => step.name === COVERED_STEP && step.shard !== undefined)
      .map((step) => ({ step, coverage: part.coverage?.[COVERED_STEP] })),
  );
  if (shards.length === 0 || shards.some((shard) => !shard.step.ok)) return {};
  if (shardsOf(shards.map((shard) => shard.step)).missing.length > 0) return {};
  const folded = mergeCoverage(
    shards.flatMap((shard) => (shard.coverage === undefined ? [] : [shard.coverage])),
  );
  const verdict = await judgeCoverage(root, folded, floor?.coverage);
  const { lines, funcs, files } = verdict.measure;
  return {
    [COVERED_STEP]: {
      findings: verdict.findings,
      output: verdict.output,
      measured: { lines, funcs, files },
    },
  };
}

/** The split a step's shards claim: of how many, how often each arrived, and which never did. */
const shardsOf = (steps: readonly PartStep[]) => {
  const total = Math.max(...steps.map((step) => step.shard?.total ?? 0));
  const seen = new Map<number, number>();
  for (const step of steps) {
    const index = step.shard?.index ?? 0;
    seen.set(index, (seen.get(index) ?? 0) + 1);
  }
  const missing = Array.from({ length: total }, (_, i) => i + 1).filter((i) => !seen.has(i));
  return { total, seen, missing };
};

const sumCounts = (steps: readonly PartStep[]): TestCounts | undefined => {
  const counted = steps.filter((step) => step.tests !== undefined);
  if (counted.length === 0) return undefined;
  const errors = counted.reduce((sum, step) => sum + (step.tests?.errors ?? 0), 0);
  return {
    ran: counted.reduce((sum, step) => sum + (step.tests?.ran ?? 0), 0),
    skipped: counted.reduce((sum, step) => sum + (step.tests?.skipped ?? 0), 0),
    ...(errors === 0 ? {} : { errors }),
  };
};

/**
 * The shards' `files` must PARTITION the corpus they all hashed: each file in exactly one shard,
 * and the union hashing to `corpusHash`. Agreeing on the hash is not agreeing on the split — shard
 * 1/2 round-robin beside 2/2 with `--timings` ran one file twice and another nowhere, green.
 */
function partitionGaps(
  name: string,
  sharded: readonly { readonly step: PartStep }[],
  gap: Gap,
): readonly Finding[] {
  const counts = new Map<string, number>();
  for (const entry of sharded) {
    for (const file of entry.step.shard?.files ?? []) counts.set(file, (counts.get(file) ?? 0) + 1);
  }
  const twice = [...counts].filter(([, count]) => count > 1).map(([file]) => file);
  const found: Finding[] = [];
  if (twice.length > 0) {
    found.push(gap(`step "${name}" ran ${twice.join(', ')} in more than one shard`, name));
  }
  // A list's fingerprint, not a credential: what the shards ran against what they all counted.
  const ranCorpus = corpusHash([...counts.keys()]);
  const countedCorpus = sharded[0]?.step.shard?.corpusHash;
  if (ranCorpus !== countedCorpus) {
    found.push(
      gap(
        `step "${name}"'s shards ran ${String(counts.size)} distinct file(s), which is not the corpus they hashed — some file ran in no shard; every shard must split one list the same way (all with --timings, or none)`,
        name,
      ),
    );
  }
  return found;
}

/** One step's entries from every part, folded into one step result and its gaps. */
function mergeStep(
  name: string,
  entries: readonly { readonly part: string; readonly step: PartStep }[],
  floor: VerifyFloor | undefined,
  kinds: Gaps,
  rider: MergeRiders[string] | undefined,
  command: string,
): StepResult {
  const gap = kinds.present;
  if (entries.length === 0) {
    return {
      name,
      ok: false,
      durationMs: 0,
      findings: [kinds.absent(`step "${name}" is in no part: ${NEVER_ARRIVED}`, name)],
    };
  }
  const sharded = entries.filter((entry) => entry.step.shard !== undefined);
  const whole = entries.filter((entry) => entry.step.shard === undefined);
  const gaps: Finding[] = [];
  if (whole.length > 1 || (whole.length > 0 && sharded.length > 0)) {
    gaps.push(
      gap(
        `step "${name}" is reported by ${String(entries.length)} parts (${entries
          .map((entry) => entry.part)
          .join(', ')}) — each step belongs to one job, or to one full set of shards`,
        name,
      ),
    );
  }
  if (sharded.length > 0) {
    const totals = new Set(sharded.map((entry) => entry.step.shard?.total));
    const hashes = new Set(sharded.map((entry) => entry.step.shard?.corpusHash));
    if (totals.size > 1) {
      gaps.push(gap(`step "${name}" mixes splits of ${[...totals].join(' and ')} shards`, name));
    }
    if (hashes.size > 1) {
      gaps.push(
        gap(
          `step "${name}"'s shards counted ${String(hashes.size)} different corpora — every job must check out the same commit`,
          name,
        ),
      );
    }
    const { total, seen, missing } = shardsOf(sharded.map((entry) => entry.step));
    const doubled = [...seen].filter(([, count]) => count > 1).map(([index]) => index);
    if (missing.length > 0) {
      gaps.push(
        kinds.absent(
          `step "${name}" is missing shard(s) ${missing.map((i) => `${String(i)}/${String(total)}`).join(', ')}: ${NEVER_ARRIVED}`,
          name,
        ),
      );
    }
    if (doubled.length > 0) {
      gaps.push(gap(`step "${name}" has shard(s) ${doubled.join(', ')} more than once`, name));
    }
    // Only over a complete, single-corpus set — any gap above already explains a partial union.
    if (gaps.length === 0) gaps.push(...partitionGaps(name, sharded, gap));
  }
  const steps = entries.map((entry) => entry.step);
  const tests = sumCounts(steps);
  // The floor each shard deferred, on the summed counts: a split step whose shards together ran
  // nothing is the same vanished suite a whole run that ran nothing is.
  const nothingRan = sharded.length > 0 && tests !== undefined && tests.ran === 0;
  const required = floorRequires(floor, name);
  const floorGap = nothingRan && required ? [skippedSuiteFinding(name, tests.skipped)] : [];
  // The browser the e2e shards deferred, on the same sum, ahead of the floor's re-run fix.
  const browser =
    name === 'e2e' && floorGap.length > 0
      ? deferredBrowserFinding(steps.flatMap((step) => step.warnings ?? []))
      : undefined;
  // Strict, on the same sum: each shard deferred it, exactly as it deferred the floor.
  const strict = nothingRan
    ? judgeUnrun(floor, name, ranNothingReason(tests), required, command)
    : [];
  // The ceiling on the SUM, always: a merge is the CI verdict, and one shard's skips say nothing.
  const skips =
    sharded.length > 0
      ? judgeSkips(name, tests, floor?.skipCeiling, {
          // Every shard had its database: one that had none skipped by design, as a whole run would.
          strictWithDatabase:
            isStrict(floor) &&
            required &&
            sharded.every((entry) => entry.step.services === 'reached'),
        })
      : { findings: [], warnings: [] };
  const riding = rider?.findings ?? [];
  const findings = [
    ...steps.flatMap((step) => step.findings),
    ...gaps,
    ...(browser === undefined ? [] : [browser]),
    ...floorGap,
    ...strict,
    ...skips.findings,
    ...riding,
  ];
  const output = [
    ...steps
      .filter((step) => !step.ok && step.output !== undefined && step.output.length > 0)
      .map((step) => step.output as string),
    ...(rider?.output === undefined ? [] : [rider.output]),
  ].join('\n');
  // Every part's advice, once each and in the order the parts reported it.
  // A `skip` why over a split step the shards together ran: each slice deferred it to the sum.
  const staleWhy =
    sharded.length > 0 && tests !== undefined && tests.ran > 0 && skipWhy(floor, name) !== undefined
      ? [msg('cli.verify.waiverStale', { step: name })]
      : [];
  const warnings = [
    ...new Set([...steps.flatMap((step) => step.warnings ?? []), ...skips.warnings, ...staleWhy]),
  ];
  const neverRan = steps.reduce((sum, step) => sum + (step.neverRan ?? 0), 0);
  const skipped =
    sharded.length > 0
      ? nothingRan && !required && strict.length === 0
      : steps.every((step) => step.skipped);
  return {
    name,
    ok:
      steps.every((step) => step.ok) &&
      gaps.length === 0 &&
      floorGap.length === 0 &&
      strict.length === 0 &&
      skips.findings.length === 0 &&
      riding.length === 0,
    // The slowest job: the parts ran side by side, and wall time is what a CI run waits on.
    durationMs: Math.max(...steps.map((step) => step.durationMs)),
    ...(skipped ? { skipped: true } : {}),
    findings,
    ...(output.length === 0 ? {} : { output }),
    ...(warnings.length === 0 ? {} : { warnings }),
    ...(neverRan === 0 ? {} : { neverRan }),
    ...(tests === undefined ? {} : { tests }),
  };
}

/** The gate verdict n parts add up to. */
export function mergeParts(
  parts: readonly VerifyPart[],
  floor: VerifyFloor | undefined,
  declared: readonly string[] = VERIFY_STEP_NAMES,
  options: MergeOptions = {},
): CommandResult {
  const kinds = gapsFor(options.command ?? GATE_COMMAND);
  const unknown = parts.flatMap((part) =>
    part.steps
      .filter((step) => !declared.includes(step.name))
      .map((step) =>
        // The unknown step's own NAME rides on `meta.step` — it is the only locator here,
        // never a path. `part.file` is already in the cause.
        kinds.present(
          `${part.file} reports "${step.name}", which x verify does not run`,
          step.name,
        ),
      ),
  );
  const steps = declared.map((name) =>
    mergeStep(
      name,
      parts.flatMap((part) =>
        part.steps.filter((step) => step.name === name).map((step) => ({ part: part.file, step })),
      ),
      floor,
      kinds,
      options.riders !== undefined && Object.hasOwn(options.riders, name)
        ? options.riders[name]
        : undefined,
      options.command ?? GATE_COMMAND,
    ),
  );
  const failed = steps.filter((step) => !step.ok).map((step) => step.name);
  const skipped = steps.filter((step) => step.skipped === true).map((step) => step.name);
  const durationMs = Math.max(0, ...parts.map((part) => part.durationMs));
  const ok = failed.length === 0 && unknown.length === 0;
  const summary = verifySummary({ results: steps, failed, skipped, totalMs: durationMs });
  const unrun = foldSkipReasons(steps, parts, floor);
  const lines = skipLines(unrun.reasons, unrun.unwaived, new Set(failed));
  const measured = Object.entries(options.riders ?? {}).flatMap(([name, rider]) =>
    rider.measured === undefined ? [] : [[name, { ...rider.measured }] as const],
  );
  return {
    ok,
    command: 'verify',
    summary: msg('cli.verify.merged', { parts: parts.length, summary }),
    steps,
    ...(lines.length === 0 ? {} : { lines }),
    ...(unknown.length === 0 ? {} : { findings: unknown }),
    data: {
      failed,
      skipped,
      durationMs,
      merged: { parts: parts.map((part) => part.file) },
      ...(measured.length === 0 ? {} : { coverage: Object.fromEntries(measured) }),
      ...(Object.keys(unrun.reasons).length === 0 ? {} : { skipReasons: unrun.reasons }),
      ...(unrun.unwaived.length === 0 ? {} : { unwaived: unrun.unwaived }),
    },
    exitCode: ok ? 0 : 1,
  };
}
