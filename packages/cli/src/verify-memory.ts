// What the gate says about memory, before its first step and after its last: the limit it read
// (cgroup or machine), the workers each parallel suite plans and why, and the peak the whole
// process tree reached. Printed on stderr beside the progress lines (`verify-progress.ts`).

import { TEST_TYPES } from '@ultimat3/testing';
import { detectCpuLimit } from './cpu-limit';
import { detectMemoryLimit } from './memory-limit';
import { msg } from './messages';
import { watchTree } from './process-tree';
import { limitsLine, planMode, SERIAL_TYPES, shareBytes } from './test-workers';
import { readVerifyFloor } from './verify-floor';
import { suiteKey, suitePlan } from './worker-peaks';

/** How often the gate's tree is read for its peak. One read is a `/proc` walk, ~5 ms. */
export const TREE_SAMPLE_MS = 1000;

export interface GateMemoryPlan {
  readonly lines: readonly string[];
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
  // An explicit `--workers` is the width: the steps never plan, so neither does the preview — a
  // budget or cap override they never read must not be reported against them.
  const reasons = await Promise.all(
    suites.map(async (type) =>
      input.workers === undefined
        ? (await suitePlan(input.env, suiteKey(input.root, type, isolate))).reason
        : `${msg('cli.verify.workers', { workers: input.workers })} (--workers)`,
    ),
  );
  // The limits line needs no test budget: a gate selecting no parallel suite never reads one.
  const memory = detectMemoryLimit();
  const first = {
    memory,
    cpu: detectCpuLimit(),
    mode: planMode(input.env),
    shareBytes: shareBytes(memory, input.env),
  };
  return {
    lines: [
      limitsLine(first),
      ...suites.map((type, at) =>
        msg('cli.verify.suitePlan', { suite: type, reason: reasons[at] ?? '' }),
      ),
    ],
  };
}

/** Starts sampling this process's tree; the returned stop gives the peak line. */
export function watchGatePeak(every: number = TREE_SAMPLE_MS): () => string {
  const stop = watchTree(process.pid, every);
  return () => {
    const peak = stop();
    return peak === undefined
      ? msg('cli.verify.peakUnmeasured')
      : msg('cli.verify.peak', { peak: gb(peak), seconds: every / 1000 });
  };
}
