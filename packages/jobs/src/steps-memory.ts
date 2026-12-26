// The in-memory `StepStore`: what `memoryJobDriver` and every runner test persist steps into.
// Split from `steps.ts` at the file-size ceiling, along the seam the pg driver already draws —
// `driver-pg.ts` holds the Postgres store, this file the map-backed one, `steps.ts` the runner
// both are handed to. Same contract, and `steps.test.ts` is where the contract is pinned.

import { LeaseLostError } from './errors';
import type { StepRecord, StepStore } from './steps-store';
import { comesLate } from './steps-store';

export function memoryStepStore(): StepStore {
  const byRun = new Map<string, Map<string, StepRecord>>();
  const runOf = (runId: string): Map<string, StepRecord> => {
    let run = byRun.get(runId);
    if (run === undefined) {
      run = new Map();
      byRun.set(runId, run);
    }
    return run;
  };
  return {
    get(runId, name) {
      return Promise.resolve(byRun.get(runId)?.get(name));
    },
    put(record, by) {
      if (by !== undefined && comesLate(record, byRun.get(record.runId)?.get(record.name))) {
        return Promise.reject(new LeaseLostError({ job: by.job, jobId: by.jobId }));
      }
      // Through JSON, exactly as the pg store persists it (`JSON.stringify(output ?? null)`): a
      // live reference replayed a `Date` here and a string in production, so a step that worked
      // in every test broke on the first retry against Postgres.
      const output: unknown = JSON.parse(JSON.stringify(record.output ?? null));
      runOf(record.runId).set(record.name, { ...record, output });
      return Promise.resolve();
    },
    list(runId) {
      const records = [...(byRun.get(runId)?.values() ?? [])];
      return Promise.resolve(records.sort((a, b) => a.startedAt - b.startedAt));
    },
    del(runId, name) {
      byRun.get(runId)?.delete(name);
      return Promise.resolve();
    },
    clear(runId) {
      byRun.delete(runId);
      return Promise.resolve();
    },
  };
}
