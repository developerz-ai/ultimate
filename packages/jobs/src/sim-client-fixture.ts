// The clients of a simulated run: they enqueue, stage in a transaction, cancel and retry, as an app,
// a tenant and an operator do. No process of the fleet, so nothing they ask is ever faulted — only
// cut between two statements, by the run.

import type { Clock } from '@ultimat3/core';
import { isUltimateError, renderThrowable } from '@ultimat3/core';
import type { Tx } from '@ultimat3/entity';
import type { JobDriver } from './driver';
import type { AnyJobHandle } from './job';
import { outboxJobsFacade } from './outbox';
import { isSimFault } from './sim-fleet-fixture';
import { SIM_TENANT } from './sim-jobs-fixture';
import type { SimCommand } from './sim-program-fixture';
import type { SimBackend } from './sim-store-fixture';
import type { SimLog, SimViewOptions } from './sim-view-fixture';
import { recordEnqueued } from './sim-view-fixture';

export interface SimClientOptions {
  readonly backend: SimBackend;
  readonly handles: readonly AnyJobHandle[];
  readonly clock: Clock;
  readonly now: () => number;
  readonly view: SimViewOptions;
  readonly log: SimLog;
  /** Failures no fault explains: the run reports them. */
  readonly unexpected: string[];
}

export interface SimClient {
  obey(command: SimCommand): Promise<void>;
  /** The row the last enqueue of this command's job and key was answered with. */
  answered(command: SimCommand): string | undefined;
}

export function simClient(options: SimClientOptions): SimClient {
  const { backend, handles, clock, now, view, log, unexpected } = options;
  const { names } = log;

  /** A client's queue: no process of the fleet, so nothing it asks is ever faulted. */
  const driver: JobDriver = {
    ...backend.driver,
    enqueue: async (request) => {
      const result = await backend.driver.enqueue(request);
      recordEnqueued(view, request, result);
      return result;
    },
    enqueueMany: async (requests) => {
      const results = await backend.driver.enqueueMany(requests);
      for (const [at, request] of requests.entries()) {
        const result = results[at];
        if (result !== undefined) recordEnqueued(view, request, result);
      }
      return results;
    },
  };
  const facadeOver = (tx: Tx | undefined) =>
    outboxJobsFacade({ store: backend.outbox('client'), clock, driver }, () => tx);
  /** The id the last enqueue of a job and key was answered with: what a client would cancel. */
  const answered = new Map<string, string>();

  const enqueue = async (command: SimCommand & { do: 'enqueue' }, v: number): Promise<void> => {
    const handle = handles[command.job];
    if (handle === undefined) return;
    const at = now();
    const via = command.via;
    const input = { job: command.job, key: command.key, v };
    const send = (tx: Tx | undefined) =>
      facadeOver(tx).enqueue(handle, input, {
        tenantId: SIM_TENANT,
        runAt: at + command.delayMs,
        ...(command.replace ? { onConflict: 'replace' as const } : {}),
        ...(command.expiresMs === undefined ? {} : { expiresAt: at + command.expiresMs }),
      });
    if (via === 'direct') {
      const result = await send(undefined);
      answered.set(`${command.job}:${command.key}`, result.id);
      log.trace(`${at} client enqueue v${v} -> ${names.row(result.id)}`);
      return;
    }
    await backend.transaction(async (tx) => {
      const result = await send(tx);
      if (via === 'commit') answered.set(`${command.job}:${command.key}`, result.id);
      log.record({ is: 'staged', id: names.row(result.id), v, committed: via === 'commit' });
    }, via);
    log.trace(`${at} client staged v${v}, ${via}`);
  };

  const enqueueMany = async (command: SimCommand & { do: 'many' }): Promise<void> => {
    const handle = handles[command.job];
    if (handle === undefined) return;
    const inputs = command.keys.map((key) => {
      versions += 1;
      return { job: command.job, key, v: versions };
    });
    const results = await facadeOver(undefined).enqueueMany(handle, inputs, {
      tenantId: SIM_TENANT,
    });
    for (const [at, result] of results.entries()) {
      answered.set(`${command.job}:${command.keys[at]}`, result.id);
    }
    log.trace(`${now()} client enqueueMany -> ${results.map((one) => names.row(one.id))}`);
  };

  /** `x jobs retry`: an ended row goes back whole; the refusals a live one earns are its answer. */
  const retry = async (jobId: string): Promise<void> => {
    const operator = backend.driver.introspect;
    if (operator === undefined) return;
    try {
      await operator.requeue(jobId);
    } catch (error) {
      if (isSimFault(error)) throw error;
      const refused = isUltimateError(error) && error.code.startsWith('X_JOB_');
      if (!refused) unexpected.push(`retry: ${renderThrowable(error)}`);
      log.trace(`${now()} client retry ${names.row(jobId)} -> refused`);
      return;
    }
    view.signals.due(now());
    // The run it was owed for is over: its next ending records a debt of its own.
    view.signals.owed(jobId, false);
    log.record({ is: 'retried', id: names.row(jobId) });
    log.trace(`${now()} client retry ${names.row(jobId)}`);
  };

  let versions = 0;
  const obey = async (command: SimCommand): Promise<void> => {
    if (command.do === 'enqueue') {
      versions += 1;
      return enqueue(command, versions);
    }
    if (command.do === 'many') return enqueueMany(command);
    const jobId = answered.get(`${command.job}:${command.key}`);
    if (jobId === undefined) return;
    if (command.do === 'retry') return retry(jobId);
    const row = await backend.driver.tenantJobs?.cancel({ jobId, tenantId: SIM_TENANT }, 'asked');
    view.signals.due(now());
    log.record({ is: 'cancelled', id: names.row(jobId), state: row?.state });
    log.trace(`${now()} client cancel ${names.row(jobId)} -> ${row?.state ?? 'no row'}`);
  };

  return {
    obey,
    answered: (command) =>
      answered.get(`${command.job}:${command.do === 'many' ? command.keys[0] : command.key}`),
  };
}
