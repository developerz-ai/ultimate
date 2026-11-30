// What the gate says about memory, before its first step and after its last: the limit it read
// (cgroup or machine), the workers each parallel suite plans and why, and the peak the whole
// process tree reached. Printed on stderr beside the progress lines (`verify-progress.ts`).

import { TEST_TYPES } from '@ultimat3/testing';
import { msg } from './messages';
import type { JsonValue } from './output';
import { watchTree } from './process-tree';
import { limitsLine, SERIAL_TYPES } from './test-workers';
import { readVerifyFloor } from './verify-floor';
import { suiteKey, suitePlan } from './worker-peaks';

/** How often the gate's tree is read for its peak. One read is a `/proc` walk, ~5 ms. */
export const TREE_SAMPLE_MS = 1000;

export interface GateMemoryPlan {
  readonly lines: readonly string[];
  readonly json: JsonValue;
}

const gb = (bytes: number): string => (bytes / 1024 ** 3).toFixed(1);

/** The parallel suites `only` selects (all of them when unset): the steps a worker plan sizes. */
const parallelSuites = (only: readonly string[] | undefined) =>
  TEST_TYPES.filter(
    (type) => !SERIAL_TYPES.includes(type) && (only === undefined || only.includes(type)),
  );

/** The limit line, then one plan line per parallel suite the run selects. */
export async function gateMemoryPlan(input: {
  readonly root: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly only?: readonly string[];
  readonly isolate?: boolean;
  readonly workers?: number;
}): Promise<GateMemoryPlan> {
  const isolate = input.isolate ?? (await readVerifyFloor(input.root))?.isolate === true;
  const suites = parallelSuites(input.only);
  const plans = await Promise.all(
    suites.map(async (type) => ({
      type,
      plan: await suitePlan(input.env, suiteKey(type, isolate)),
    })),
  );
  const first = plans[0]?.plan ?? (await suitePlan(input.env, suiteKey('unit', isolate)));
  const reasonOf = (reason: string): string =>
    input.workers === undefined
      ? reason
      : `${msg('cli.verify.workers', { workers: input.workers })} (--workers)`;
  return {
    lines: [
      limitsLine(first),
      ...plans.map(({ type, plan }) =>
        msg('cli.verify.suitePlan', { suite: type, reason: reasonOf(plan.reason) }),
      ),
    ],
    json: {
      mode: first.mode,
      memoryBytes: first.memory.bytes,
      memorySource: first.memory.source,
      cpus: first.cpu.cpus,
      cpuSource: first.cpu.source,
      suites: Object.fromEntries(
        plans.map(({ type, plan }) => [
          type,
          {
            workers: input.workers ?? plan.workers,
            cpuWorkers: plan.cpuWorkers,
            memoryWorkers: plan.memoryWorkers,
            budgetBytes: plan.budgetBytes,
            perWorkerBytes: plan.perWorkerBytes,
          },
        ]),
      ),
    },
  };
}

/** Starts sampling this process's tree; the returned stop gives the peak line. */
export function watchGatePeak(
  every: number = TREE_SAMPLE_MS,
): () => { line: string; bytes: number } {
  const stop = watchTree(process.pid, every);
  return () => {
    const bytes = stop();
    return { bytes, line: msg('cli.verify.peak', { peak: gb(bytes), seconds: every / 1000 }) };
  };
}
