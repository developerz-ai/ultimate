// What the gate says about memory, before its first step and after its last: the limit it read
// (cgroup or machine), the one shared budget and every pool width it plans, and the peak the whole
// process tree reached with its phase/pool contributors. Printed on stderr beside the progress
// lines (`verify-progress.ts`).

import { TEST_TYPES } from '@ultimat3/testing';
import type { PoolInput } from './concurrency-budget';
import { budgetReadings, laneAllowances, POOL_UNIT_BYTES, widths } from './concurrency-budget';
import { E2E_LANE_PEAK_MB, LINT_PEAK_MB } from './heavy-weights';
import { msg } from './messages';
import type { PeakAttribution } from './process-tree';
import { readProcessTable, watchTreeLabelled } from './process-tree';
import { limitsLine, planMode, SERIAL_TYPES, shareBytes } from './test-workers';
import { e2eBesideLive } from './verify-e2e-lane';
import { readVerifyFloor } from './verify-floor';
import { leftOutOfCi } from './verify-local-only';
import { BESIDE_SERIAL_SUITES, SERIAL_SUITES } from './verify-run';
import { inCi } from './verify-skip-ceiling';
import type { VerifyStepName } from './verify-step';
import { VERIFY_STEP_NAMES } from './verify-step';
import { suiteKey, suitePlan, suiteWorkerBytes } from './worker-peaks';

/** How often the gate's tree is read for its peak. One read is a `/proc` walk, ~5 ms. */
export const TREE_SAMPLE_MS = 1000;

export interface GateMemoryPlan {
  readonly lines: readonly string[];
}

const mib = (bytes: number): string => String(bytes / (1024 * 1024));

/** The parallel suites `only` selects (all of them when unset): the steps a worker plan sizes. */
const parallelSuites = (only: readonly string[] | undefined) =>
  TEST_TYPES.filter(
    (type) => !SERIAL_TYPES.includes(type) && (only === undefined || only.includes(type)),
  );

/** One shared budget and every pool width, from the same readings the gate will run with. */
export function sharedBudgetLine(reading: PoolInput, workers?: number | 'none'): string {
  const sizes = widths(reading);
  const budget = reading.budget;
  return msg('cli.plan.sharedBudget', {
    available: String(budget.availableBytes),
    total: mib(reading.memory.bytes),
    reserve: mib(budget.reserveBytes),
    source: msg(
      reading.memory.source === 'cgroup'
        ? 'cli.plan.budgetSourceCgroup'
        : 'cli.plan.budgetSourceMachine',
    ),
    workers: String(workers ?? sizes.testWorkers),
    bundler: String(sizes.bundler),
    compiler: String(sizes.compiler),
    appGates: String(sizes.appGates),
  });
}

/** Map every admitted step to its allowance. Serial suite steps reuse one lane, not one per suite. */
export async function overlapAllocations(
  selected: readonly VerifyStepName[],
  reading: PoolInput,
  root: string,
  isolate: boolean,
  workers?: number,
): Promise<ReadonlyMap<VerifyStepName, number>> {
  const lanes = new Map<VerifyStepName, number>();
  if (workers !== undefined) return lanes;
  const browser = selected.includes('live') && e2eBesideLive({ root });
  const grouped = selected.filter(
    (name) => BESIDE_SERIAL_SUITES.has(name) || (browser && name === 'e2e'),
  );
  const serial = selected.filter((name) => SERIAL_SUITES.includes(name) && !grouped.includes(name));
  if (!serial.length || !grouped.length) return lanes;
  const serialCosts = await Promise.all(
    serial.map((name) => suiteWorkerBytes(reading.env, suiteKey(root, name, isolate))),
  );
  const costs = [Math.max(...serialCosts)];
  const admitted: VerifyStepName[] = [];
  for (const name of grouped.sort((a, b) => Number(b === 'e2e') - Number(a === 'e2e'))) {
    if (costs.length >= reading.cpu.cpus) break;
    const cost =
      name === 'e2e'
        ? E2E_LANE_PEAK_MB * 2 ** 20
        : name === 'lint'
          ? LINT_PEAK_MB * 2 ** 20
          : POOL_UNIT_BYTES.compiler;
    const allowances = laneAllowances(reading.budget.availableBytes, [...costs, cost]);
    const serialBytes = allowances[0];
    if (serialBytes === undefined) continue;
    costs.push(cost);
    admitted.push(name);
    for (const suite of serial) lanes.set(suite, serialBytes);
    for (const [index, step] of admitted.entries()) lanes.set(step, allowances[index + 1] ?? 0);
  }
  return lanes;
}

/** The limit line, the shared budget with every pool width, then one line per parallel suite. */
export async function gateMemoryPlan(input: {
  readonly root: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly only?: readonly string[];
  readonly isolate?: boolean;
  readonly workers?: number;
}): Promise<GateMemoryPlan> {
  const floor = await readVerifyFloor(input.root);
  const isolate = input.isolate ?? floor?.isolate === true;
  const selected = VERIFY_STEP_NAMES.filter(
    (name) =>
      (input.only === undefined || input.only.includes(name)) &&
      !leftOutOfCi(floor?.localOnly, name, inCi(input.env), input.only),
  );
  const reading = budgetReadings(input.env);
  const lanes = await overlapAllocations(selected, reading, input.root, isolate, input.workers);
  const browser = selected.includes('live') && e2eBesideLive(input);
  const serial = [...lanes.keys()].filter(
    (name) => SERIAL_SUITES.includes(name) && !(browser && name === 'e2e'),
  );
  const allocation = new Set(
    [...lanes].map(
      ([name, bytes]) => `${serial.includes(name) ? serial.join('/') : name}: ${mib(bytes)} MiB`,
    ),
  );
  const suites = parallelSuites(selected);
  // An explicit `--workers` is the width: the steps never plan, so neither does the preview — a
  // budget or cap override they never read must not be reported against them.
  const plans = await Promise.all(
    suites.map(async (type) =>
      input.workers === undefined
        ? suitePlan(
            lanes.has(type)
              ? { ...input.env, ULTIMATE_LANE_BYTES: String(lanes.get(type)) }
              : input.env,
            suiteKey(input.root, type, isolate),
          )
        : {
            workers: input.workers,
            reason: `${msg('cli.verify.workers', { workers: input.workers })} (--workers)`,
          },
    ),
  );
  // The limits line needs no test budget: a gate selecting no parallel suite never reads one.
  const first = {
    memory: reading.memory,
    cpu: reading.cpu,
    mode: planMode(input.env),
    shareBytes: shareBytes(reading.memory, input.env),
  };
  const workers = plans.length === 0 ? 'none' : Math.max(...plans.map((plan) => plan.workers));
  return {
    lines: [
      limitsLine(first),
      sharedBudgetLine(reading, workers),
      msg('cli.plan.overlapAllocation', {
        lanes: [...allocation].join(', ') || msg('cli.verify.peakEmpty'),
      }),
      ...suites.map((type, at) =>
        msg('cli.verify.suitePlan', { suite: type, reason: plans[at]?.reason ?? '' }),
      ),
    ],
  };
}

/** Active phase names and disjoint pool bytes belong to the same high-water sample. */
export function peakReport(peak: PeakAttribution | undefined, every = TREE_SAMPLE_MS): string {
  if (!peak) return msg('cli.verify.peakUnmeasured');
  return [
    msg('cli.verify.peak', {
      peak: mib(peak.peakBytes),
      at: new Date(peak.at).toISOString(),
      seconds: every / 1000,
    }),
    msg('cli.verify.peakPhases', { phases: peak.phases.join(', ') || msg('cli.verify.peakEmpty') }),
    msg('cli.verify.peakPools', {
      pools: [
        ...peak.pools.map(({ label, bytes }) => `${label} ${mib(bytes)} MiB`),
        msg('cli.verify.peakResidue', {
          parent: mib(peak.parentBytes),
          unknown: mib(peak.unknownBytes),
        }),
      ].join(', '),
    }),
  ].join('; ');
}

export function watchGatePeak(
  phases: () => readonly string[],
  every = TREE_SAMPLE_MS,
): () => string {
  const sampler = watchTreeLabelled(process.pid, every, { phases });
  sampler.sample(readProcessTable());
  return () => {
    sampler.stop();
    sampler.sample(readProcessTable());
    return peakReport(sampler.peak(), every);
  };
}
