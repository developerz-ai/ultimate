#!/usr/bin/env bun
// The `gate` matrix of ci.yml: `x verify plan`'s groups, each cut into the shards its measured time
// needs, each part with the test services it starts. Committed as static rows, because a job that
// PRINTS a matrix is a job every part waits on: 20-46 s of queue and setup before the first test
// (eight pull-request runs, 2026-12-21; docs/history/ci-split.md). `--write` rewrites the rows;
// `scripts/ci-workflow-shape.test.ts` is red while they are not this answer.
//
//   bun run scripts/ci-gate-matrix.ts [--write] [--json]

import type { PartNeeds, PlanPart } from '../packages/cli/src/verify-plan';
import { MIN_SPLIT_PARTS, verifyPlan } from '../packages/cli/src/verify-plan';
import { SHARDABLE_STEPS } from '../packages/cli/src/verify-shard';
import type { VerifyStepName } from '../packages/cli/src/verify-step';
import { VERIFY_STEP_NAMES } from '../packages/cli/src/verify-step';
import { flagBool, parseScriptArgs } from './lib/args';
import { E2E_WEIGHTS_FILE, WEIGHTS_FILE } from './lib/ci/test-weights';
import { report } from './lib/log';
import { repoRoot } from './lib/run';
import { ScriptError } from './lib/script-error';

export const CI_WORKFLOW = '.github/workflows/ci.yml';
/** What a refusal names, and what the shape test prints when the rows are stale. */
export const WRITE_MATRIX = 'bun run scripts/ci-gate-matrix.ts --write';

/**
 * Runners per group, from the seconds the parts printed (docs/history/ci-split.md, 2026-12-24):
 * `unit` with `contract` and `job` is ~1,150 s of four-core work, `e2e` ~310 s in one process,
 * `live` ~360 s. A group the plan adds and this table does not name runs whole, on one runner.
 */
export const GROUP_SHARDS: Readonly<Record<string, number>> = { unit: 7, live: 3, e2e: 2 };

const EVERY_SERVICE = 'postgres postgres-standby postgres-tls pooler redis nats s3 mailpit';
const EVERY_URL =
  'TEST_DATABASE_URL|TEST_STANDBY_URL|TEST_POOLER_URL|TEST_REPLICATION_URL|TEST_TLS_REPLICATION_URL|TEST_TLS_ROOT_CERT|TEST_REDIS_URL|TEST_NATS_URL|TEST_S3_URL|TEST_SMTP_URL';

/** The compose services a level starts and the `TEST_*` names it exports — spelled here, once. */
export const PART_SERVICES: Readonly<
  Record<PartNeeds, { readonly services: string; readonly urls: string } | undefined>
> = {
  none: undefined,
  database: { services: 'postgres', urls: 'TEST_DATABASE_URL' },
  services: { services: EVERY_SERVICE, urls: EVERY_URL },
};

/**
 * The parts, slowest group first. The groups and what each needs are the plan's; a group is its
 * SHARDABLE steps, and everything a shard may not name — `typecheck` beside `e2e` in the plan —
 * joins the static part, where the runner starts it alone and first (`tsc -b` writes).
 */
export function gateParts(shards: Readonly<Record<string, number>> = GROUP_SHARDS): PlanPart[] {
  const plan = verifyPlan(MIN_SPLIT_PARTS);
  const grouped = new Set<VerifyStepName>();
  const parts: PlanPart[] = [];
  for (const { part, only, needs } of plan) {
    const steps = only.filter((step) => SHARDABLE_STEPS.includes(step));
    if (steps.length === 0) continue;
    for (const step of steps) grouped.add(step);
    const group = part.replace(/-\d+$/, '');
    const total = Object.hasOwn(shards, group) ? (shards[group] ?? 1) : 1;
    for (let index = 1; index <= total; index += 1) {
      parts.push({
        part: total === 1 ? group : `${group}-${String(index)}`,
        only: steps,
        ...(total === 1 ? {} : { shard: `${String(index)}/${String(total)}` }),
        needs,
      });
    }
  }
  const rest = VERIFY_STEP_NAMES.filter((step) => !grouped.has(step));
  return [...parts, { part: 'static', only: rest, needs: 'none' }];
}

/** One matrix row, every value a string, as the workflow's `include:` holds it. */
export type GateRow = Readonly<Record<string, string>>;

/** The weights a shard is dealt on: `e2e` has its own, every other split step CI's timings. */
const weightsOf = (only: readonly VerifyStepName[]): string =>
  only.includes('e2e') ? E2E_WEIGHTS_FILE : WEIGHTS_FILE;

export const gateRows = (parts: readonly PlanPart[] = gateParts()): GateRow[] =>
  parts.map(({ part, only, shard, needs }) => ({
    part,
    only: only.join(','),
    ...(shard === undefined ? {} : { shard, timings: weightsOf(only) }),
    needs,
    ...PART_SERVICES[needs],
  }));

const BEGIN = '# gate-matrix:begin';
const END = '# gate-matrix:end';

const renderRows = (rows: readonly GateRow[], indent: string): string =>
  rows
    .map((row) =>
      Object.entries(row)
        .map(([key, value], at) => `${indent}${at === 0 ? '- ' : '  '}${key}: ${value}`)
        .join('\n'),
    )
    .join('\n');

/** `workflow` with the lines between the two markers replaced, or undefined when one is missing. */
export function withGateRows(workflow: string, rows: readonly GateRow[]): string | undefined {
  const lines = workflow.split('\n');
  const begin = lines.findIndex((line) => line.trim().startsWith(BEGIN));
  const end = lines.findIndex((line) => line.trim().startsWith(END));
  if (begin === -1 || end < begin) return undefined;
  const indent = /^\s*/.exec(lines[begin] ?? '')?.[0] ?? '';
  return [...lines.slice(0, begin + 1), renderRows(rows, indent), ...lines.slice(end)].join('\n');
}

if (import.meta.main) {
  const args = parseScriptArgs(Bun.argv.slice(2), {
    names: ['write'],
    values: [],
    refuse: (unknown) =>
      new ScriptError({
        code: 'X_CLI_BAD_FLAG',
        cause: `ci-gate-matrix reads --write and --json only, and was given --${unknown.join(', --')}`,
        fix: 'bun run scripts/ci-gate-matrix.ts --json   # then --write',
      }),
  });
  const path = `${repoRoot()}/${CI_WORKFLOW}`;
  const rows = gateRows();
  const before = await Bun.file(path).text();
  const after = withGateRows(before, rows);
  if (after === undefined) {
    throw new ScriptError({
      code: 'X_CLI_BAD_FLAG',
      cause: `${CI_WORKFLOW} holds no "${BEGIN}" … "${END}" pair, so --write has no rows to replace`,
      fix: `grep -n 'include:' .github/workflows/ci.yml   # under jobs.gate.strategy.matrix.include add the lines ${BEGIN} and ${END}, then: ${WRITE_MATRIX}`,
    });
  }
  const write = flagBool(args, 'write');
  const stale = after !== before;
  if (write && stale) await Bun.write(path, after);
  const holds = `${CI_WORKFLOW} holds the ${String(rows.length)} gate part(s) the plan gives`;
  const wrote = `${CI_WORKFLOW}: ${String(rows.length)} gate part(s) written`;
  const dry = `${CI_WORKFLOW}'s gate rows are stale; nothing written — ${WRITE_MATRIX}`;
  report(
    {
      ok: true,
      script: 'ci-gate-matrix',
      summary: stale ? (write ? wrote : dry) : holds,
      data: { stale: stale && !write, rows },
      lines: rows.map(({ part, only, shard, needs }) =>
        [part, `--only ${only}`, ...(shard ? [`--shard ${shard}`] : []), `(${needs})`].join('  '),
      ),
    },
    args.json,
  );
}
