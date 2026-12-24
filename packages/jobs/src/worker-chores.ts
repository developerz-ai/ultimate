// What a worker does beside claiming, asked on every claim pass and done on its own intervals: publish
// the queue's metrics, and start the runs a worker of an older release left waiting behind one it
// ended (`JobDriver.startStranded`). Neither ever costs a pass.

import type { Clock } from '@ultimat3/core';
import { logger, renderThrowable } from '@ultimat3/core';
import { nowMs } from './clock';
import type { JobDriver } from './driver';
import { registeredJobs } from './job';
import { createQueueDepthPublisher, type QueueDepthPublisher } from './worker-queue-depth';

/** The most runs one look starts: the rest are the next one's, a minute later. */
const STRANDED_LIMIT = 50;
/** A look that found one is followed by another in a minute, and one that found none rests for five. */
const LOOK_AGAIN_MS = 60_000;
const REST_MS = 300_000;

interface WorkerChoresOptions {
  readonly driver: JobDriver;
  readonly clock: Clock | undefined;
  readonly workerId: string;
}

/** Only a job that compensates has a next run recorded: an app with none sends no statement here. */
function strandedRecovery({ driver, clock, workerId }: WorkerChoresOptions): () => Promise<void> {
  let next = Number.NEGATIVE_INFINITY;
  return async () => {
    if (driver.startStranded === undefined) return;
    const now = nowMs(clock);
    if (now < next) return;
    const names = registeredJobs()
      .filter((handle) => handle.compensates)
      .map((handle) => handle.name);
    if (names.length === 0) return;
    next = now + REST_MS;
    try {
      const started = await driver.startStranded(names, STRANDED_LIMIT);
      if (started === 0) return;
      next = now + LOOK_AGAIN_MS;
      // info: a rare outcome — accepted work an older worker had left behind in a deploy starts here, late.
      logger.info('jobs.next-run.recovered', { workerId, started });
    } catch (error) {
      next = now + LOOK_AGAIN_MS;
      logger.warn('jobs.next-run.recovery-failed', { workerId, error: renderThrowable(error) });
    }
  };
}

export function createWorkerChores(options: WorkerChoresOptions): QueueDepthPublisher {
  const publish = createQueueDepthPublisher(options);
  const recover = strandedRecovery(options);
  const chores = async (): Promise<void> => {
    await publish();
    await recover();
  };
  return Object.assign(chores, { retractDemand: publish.retractDemand });
}
