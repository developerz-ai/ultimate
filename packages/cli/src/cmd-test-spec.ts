// `x test`'s declaration, apart from its body: the parser, `x help` and the `errors` step
// read it without loading `cmd-test.ts`, which `registry.ts` imports only when the command runs.

import { TEST_TYPES } from '@ultimat3/testing/test-types';
import { DEFAULT_BASE_HELP } from './affected-base';
import type { CommandSpec } from './parse';
import {
  BUDGET_RULE,
  ISOLATED_WORKER_BYTES,
  SERIAL_TYPES,
  WORKER_BYTES,
  WORKER_CEILING,
  WORKER_FLOOR,
} from './test-workers';

export const testSpec: CommandSpec = {
  name: 'test',
  summary:
    'run one test type — or the whole suite — across N workers, one isolated database per worker',
  usage: `x test [${TEST_TYPES.join('|')}] [--filter path[,path…]] [--allow-empty] [--sample N] [--affected [--base ref] [--dirty]] [--workers N] [--isolate] [--seed N] [--json] [-- <bun test flags>]`,
  positionalChoices: TEST_TYPES,
  // The one command that hands a tail to another tool — `bun test` — and the reason
  // `CommandSpec.passthrough` exists: `x test unit -- --coverage --bail` parsed both flags and
  // dropped both, so a run that measured no coverage reported exactly what a coverage run does.
  passthrough: true,
  flags: [
    {
      name: 'workers',
      type: 'string',
      summary: `bun worker count (default: min(cores, less one for the parent off CI; ${BUDGET_RULE}, over each worker's measured p95 peak, ${WORKER_BYTES / 2 ** 30} GiB, ${ISOLATED_WORKER_BYTES / 2 ** 30} GiB isolated, until measured); ULTIMATE_TEST_MEMORY_BUDGET and ULTIMATE_TEST_MAX_WORKERS override, min ${WORKER_FLOOR}; max ${WORKER_CEILING}); clamped to the file count, and to 1 for ${SERIAL_TYPES.join(' and ')}`,
    },
    {
      name: 'isolate',
      type: 'boolean',
      summary:
        'a fresh global per test file (bun test --isolate) — off by default since 22.7; x.verify.json "isolate": true makes it the repo default',
    },
    {
      name: 'filter',
      type: 'string',
      summary: 'only files whose path contains this substring — or any of several, comma-separated',
    },
    {
      name: 'allow-empty',
      type: 'boolean',
      summary:
        'a selection that matches no test file exits 0 with a line saying so, instead of X_TEST_NO_FILES',
    },
    {
      name: 'sample',
      type: 'string',
      summary:
        'run at most N files of the selected type — a fast signal for the eval loop, never a gate',
    },
    {
      name: 'affected',
      type: 'boolean',
      summary:
        'only the tests a diff can break: in an app root, the test files whose import closure meets it (data.affected.tests says which and why); elsewhere, the workspaces it touches and everything depending on them',
    },
    {
      name: 'base',
      type: 'string',
      summary: `--affected: git ref to diff against, merge-base style (default: ${DEFAULT_BASE_HELP})`,
    },
    {
      name: 'seed',
      type: 'string',
      summary:
        'replay one simulateJobs seed — the N an X_JOB_SIM_INVARIANT names — in every file the run selects (ULTIMATE_JOB_SIM_SEED)',
    },
    {
      name: 'dirty',
      type: 'boolean',
      summary: '--affected: also count uncommitted work, whichever agent in this checkout made it',
    },
  ],
};
