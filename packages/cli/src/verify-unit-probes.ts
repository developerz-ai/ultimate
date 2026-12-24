// The unit step's two checks that are not test files: an app's factory lint (`verify-factories.ts`)
// and its seed run (`verify-seeds.ts`), so a factory or a seed row its entity refuses is found here,
// with the entity's own code, not by every test that uses it or inside e2e's X_E2E_APP_FAILED.
//
// Two children, each run once, WHEREVER the step has a free worker: the suite's pool starts them on
// a worker with no slice left (`verify-coverage-run.ts`), and `findings()` starts any it did not. After
// the suite every gate waited their whole length; the seed run alone is 2.4 s of CPU on a fresh
// scaffold (2026-12-24).

import type { Runner } from './exec';
import type { Finding } from './output';
import { factoryFindings } from './verify-factories';
import { seedFindings } from './verify-seeds';

export interface UnitProbes {
  /** One job per probe for the suite's pool. None rejects: `findings()` is where a throw surfaces. */
  readonly jobs: readonly (() => Promise<void>)[];
  /** Every probe's findings, factories first; starts what no pool took. */
  findings(): Promise<readonly Finding[]>;
}

/** The first call runs it, every later one answers the same promise. */
const once = <T>(run: () => Promise<T>): (() => Promise<T>) => {
  let started: Promise<T> | undefined;
  return () => {
    started ??= run();
    return started;
  };
};

export function unitProbes(root: string, runner: Runner): UnitProbes {
  const probes = [
    once(() => factoryFindings(root, runner)),
    once(() => seedFindings(root, runner)),
  ];
  return {
    jobs: probes.map((probe) => async () => {
      await probe().catch(() => undefined);
    }),
    findings: async () => (await Promise.all(probes.map((probe) => probe()))).flat(),
  };
}
