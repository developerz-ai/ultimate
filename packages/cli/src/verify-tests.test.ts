// Which gate step spreads across processes and which one cannot, asserted through the steps
// themselves rather than through the table that declares it — a table nobody reads is a comment.
// The runner is fake on purpose: a real `bun test` here would be testing Bun.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive: `mkdtemp`/`rm` build and remove the throwaway tree
// these steps discover over, `tmpdir` says where, and `join` is the host-separator path into it.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { TEST_TYPES } from '@ultimat3/testing';
import type { ExecOptions, ExecResult } from './exec';
import { belongsToType } from './test-select';
import { filesIn } from './test-shards';
import { SERIAL_TYPES } from './test-workers';
import { SEEDS_PROBE_MARKER } from './verify-seeds';
import type { VerifyContext, VerifyStep } from './verify-step';
import {
  E2E_PATH_GLOBS,
  E2E_TEST_TIMEOUT_MS,
  ownerOf,
  resetTestDiscovery,
  TEST_STEPS,
  testStepCommand,
  typeFiltersOf,
} from './verify-tests';

interface Call {
  readonly command: readonly string[];
  readonly worker: string | undefined;
}

let root = '';
const calls: Call[] = [];

const runner = async (command: readonly string[], options?: ExecOptions): Promise<ExecResult> => {
  calls.push({ command, worker: options?.env?.['ULTIMATE_TEST_WORKER'] });
  // Counts, as every finished `bun test` prints: exit 0 without them is a run that left early.
  return { command, ok: true, code: 0, stdout: ' 1 pass\n 0 fail\n', stderr: '', durationMs: 1 };
};

const ctx = (workers: number): VerifyContext => ({ root, runner, workers });

const stepFor = (name: string): VerifyStep => {
  const step = TEST_STEPS.find((candidate) => candidate.name === name);
  if (step === undefined) expect.unreachable(`no ${name} step`);
  return step;
};

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'x-verify-tests-'));
  // Twelve unit files and three live ones: enough that a four-worker split is visibly a split.
  for (let i = 0; i < 12; i += 1) {
    await Bun.write(join(root, `pkg/unit-${i}.test.ts`), `// ${'x'.repeat(i * 10)}\n`);
  }
  for (let i = 0; i < 3; i += 1) {
    await Bun.write(join(root, `pkg/feed-${i}.live.test.ts`), '// live\n');
  }
  resetTestDiscovery();
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
  resetTestDiscovery();
});

describe('unit · the gate runs its test steps in parallel', () => {
  test('unit is ONE bun test at the asked width, not one process per worker', async () => {
    calls.length = 0;
    const outcome = await stepFor('unit').run(ctx(4));
    expect(outcome.ok).toBe(true);
    expect(outcome.workers).toBe(4);
    expect(calls.length).toBe(1);
    expect(calls[0]?.command).toContain('--parallel=4');
    // Bun numbers its own workers; pinning them all to one database would switch the numbered
    // test databases off without changing a line of `@ultimat3/testing`.
    expect(calls[0]?.worker).toBeUndefined();
  });

  test('a file is passed once, so nothing is run twice or dropped', async () => {
    calls.length = 0;
    await stepFor('unit').run(ctx(4));
    const files = filesIn(calls[0]?.command ?? []);
    expect(files.length).toBe(12);
    expect(new Set(files).size).toBe(12);
  });

  test('--workers 1 is one worker, and the selection is still every file', async () => {
    calls.length = 0;
    const outcome = await stepFor('unit').run(ctx(1));
    expect(outcome.workers).toBe(1);
    expect(calls.length).toBe(1);
    expect(calls[0]?.command).toContain('--parallel=1');
    expect(filesIn(calls[0]?.command ?? []).length).toBe(12);
  });
});

describe('unit · a step reports what bun actually ran, not just how it exited', () => {
  // Verbatim bun 1.3.14 output for a file whose whole describe block is `skipIf`-ed away. The
  // step exits 0, so the exit code alone reports it green — which is how `live` passed the gate
  // over 114 skipped tests and 4 real ones.
  const skippedSummary = ' 0 pass\n 2 skip\n 0 fail\nRan 2 tests across 1 file. [240.00ms]\n';
  const ranSummary = ' 7 pass\n 1 skip\n 0 fail\nRan 8 tests across 2 files. [12.00ms]\n';

  const counting = (stdout: string): VerifyContext => ({
    root,
    workers: 2,
    runner: async (command) => ({ command, ok: true, code: 0, stdout, stderr: '', durationMs: 1 }),
  });

  // ONE summary now, because the step is one `bun test --parallel=N` rather than N processes
  // whose summaries were summed. The number is what the whole run reported, and it is still what
  // the suite ratchet reads to tell "this step ran" from "this step skipped itself to nothing".
  test('a parallel step reads the run summary into what it ran and what it skipped', async () => {
    const outcome = await stepFor('unit').run(counting(skippedSummary));
    expect(outcome.tests).toEqual({ ran: 0, skipped: 2 });
  });

  test('pass and fail both count as ran — a suite that failed is a suite that executed', async () => {
    const outcome = await stepFor('unit').run(counting(ranSummary));
    expect(outcome.tests).toEqual({ ran: 7, skipped: 1 });
  });

  test('a serial step reads its one summary the same way', async () => {
    const outcome = await stepFor('live').run(counting(skippedSummary));
    expect(outcome.workers).toBe(1);
    expect(outcome.tests).toEqual({ ran: 0, skipped: 2 });
  });

  // Output this cannot recognise is a runner that died before it printed a summary. Reporting
  // zero there would turn a crash into a vanished suite and send the reader at the wrong file.
  test('output with no summary in it is not read as a suite that ran nothing', async () => {
    const outcome = await stepFor('live').run(counting('bun: command not found\n'));
    expect(outcome.tests?.ran).toBeGreaterThan(0);
  });
});

describe('unit · a type claims a file by a boundary, never a bare substring', () => {
  // The e2e filter was the bare word `e2e` matched against the whole path, so a file whose NAME
  // merely holds those three characters joined the e2e step — and left the unit step, which
  // selects by exclusion. Both halves are asserted, because the file has to land in exactly one.
  test('e2e claims the directory and the suffix, and refuses a name that only contains e2e', () => {
    expect(belongsToType('packages/x/src/e2e-helpers.test.ts', 'e2e')).toBe(false);
    expect(belongsToType('packages/x/src/e2e-helpers.test.ts', 'unit')).toBe(true);
    expect(belongsToType('packages/x/e2e/boot.test.ts', 'e2e')).toBe(true);
    expect(belongsToType('packages/x/src/boot.e2e.test.ts', 'e2e')).toBe(true);
  });

  test('every typed step passes bun exactly the filters that decide the type', () => {
    // `e2e/` and not `/e2e/`: bun matches a filter against the cwd-relative path and answers
    // `Test filter "/e2e/" had no matches` for the anchored form — measured on bun 1.3.14. The
    // step's argv and `belongsToType` must stay one predicate, so this is the form both use.
    expect([...typeFiltersOf('e2e')]).toEqual(['.e2e.test.', 'e2e/']);
    const command = testStepCommand('e2e');
    expect(command.slice(0, 2)).toEqual(['bun', 'test']);
    for (const filter of typeFiltersOf('e2e')) expect(command).toContain(filter);
    for (const type of ['contract', 'live', 'job', 'eval'] as const) {
      expect([...typeFiltersOf(type)]).toEqual([`.${type}.test.`]);
    }
  });

  // Two rules can match one path, and until 2026-08 both claimed it: the `contract` step selected
  // `e2e/payment.contract.test.ts` by name while the `e2e` step's argv selected it by directory, so
  // one test ran twice in one gate — and a second run proves nothing the first did not.
  test('a typed filename inside e2e/ belongs to its NAME, and only to it', () => {
    const path = 'packages/app/e2e/payment.contract.test.ts';
    expect(ownerOf(path)).toBe('contract');
    expect(belongsToType(path, 'contract')).toBe(true);
    expect(belongsToType(path, 'e2e')).toBe(false);
    // The directory still decides for a filename that declares nothing.
    expect(ownerOf('packages/app/e2e/boot.test.ts')).toBe('e2e');
  });

  test('the e2e step gives each test the budget a first navigation under x dev needs', () => {
    // bun's own default is 5 s, and a first navigation waits on `x dev` compiling the route and its
    // island — a timeout there reads as an app bug that is not one. No other type is widened.
    expect(testStepCommand('e2e')).toContain(`--timeout=${String(E2E_TEST_TIMEOUT_MS)}`);
    expect(E2E_TEST_TIMEOUT_MS).toBe(60_000);
    expect(testStepCommand('live').join(' ')).not.toContain('--timeout');
  });

  test('the e2e step is told to skip the files its directory filter does not own', () => {
    // The file list is only half of it: `e2e` is SERIAL, so what it actually runs is this argv —
    // exclusivity that lived only in `ownerOf` would still have handed bun the file.
    expect(testStepCommand('e2e')).toContain(
      '--path-ignore-patterns=**/e2e/**/*.{contract,live,job,eval}.test.*',
    );
    // e2e's own suffix is never disowned by its own step.
    expect(testStepCommand('e2e').join(' ')).not.toContain('e2e}.test.*');
  });

  test('no path has two owners', () => {
    const paths = [
      'packages/app/e2e/payment.contract.test.ts',
      'packages/app/e2e/feed.live.test.ts',
      'packages/app/e2e/boot.test.ts',
      'packages/app/src/boot.e2e.test.ts',
      'packages/app/src/prompt.eval.test.ts',
      'packages/app/src/e2e-helpers.test.ts',
      'packages/app/src/plain.test.ts',
    ];
    for (const path of paths) {
      expect(TEST_TYPES.filter((type) => belongsToType(path, type))).toEqual([ownerOf(path)]);
    }
  });
});

describe('unit · the two types that cannot be split stay serial', () => {
  test('live runs as one process no matter how many workers are asked for', async () => {
    calls.length = 0;
    const outcome = await stepFor('live').run(ctx(8));
    // A cluster-wide replication slot is not isolated by a per-worker database, so this type is
    // one process by design — and the report says so rather than leaving a reader to infer it.
    expect(outcome.workers).toBe(1);
    expect(calls.length).toBe(1);
    expect(calls[0]?.worker).toBeUndefined();
    expect(calls[0]?.command.slice(0, 2)).toEqual(['bun', 'test']);
  });

  test('the serial list is exactly the two types with a documented reason', () => {
    expect([...SERIAL_TYPES]).toEqual(['live', 'e2e']);
  });
});

/**
 * The six types are `@ultimat3/testing`'s declaration — `unitTest`, `contractTest` and the rest
 * prefix a test's reported name with one, and this package selects a suite by the same word. Two
 * lists is one edit away from a gate step that discovers files no helper produces, or a helper
 * whose type no step runs.
 */
describe('unit · the test-type vocabulary has one owner', () => {
  test('the gate reads the same list the test helpers declare', () => {
    // `cli -> testing` is a declared sideways edge and `@ultimat3/testing` is already a runtime
    // dependency of this package, so the import is the cheap half of the fix — and the only path:
    // `@ultimat3/cli` publishes no second `TEST_TYPES` (`bun run flight-copies`).
    expect(TEST_STEPS.map((step) => step.name)).toEqual([...TEST_TYPES]);
  });
});

describe('unit · E2E_PATH_GLOBS is the e2e step, spelt as globs', () => {
  // The coverage gate and the unit step ignore by these globs, the e2e step selects by substrings:
  // a path the two readings disagree on is either run twice or measured by nobody.
  const PATHS = [
    'packages/cli/e2e/upgrade.e2e.test.ts',
    'packages/cli/e2e/helpers.test.ts',
    'packages/cli/src/cdp-shot-popup.e2e.test.ts',
    'apps/web/app-e2e/checkout.test.ts',
    'packages/cli/src/e2e-helpers.test.ts',
    'packages/cli/src/serve.live.test.ts',
    'packages/cli/src/hold.test.ts',
  ];

  test('a glob matches exactly the files the e2e step selects', () => {
    const globs = E2E_PATH_GLOBS.map((glob) => new Bun.Glob(glob));
    for (const path of PATHS) {
      const selected = typeFiltersOf('e2e').some((filter) => path.includes(filter));
      expect({ path, ignored: globs.some((glob) => glob.match(path)) }).toEqual({
        path,
        ignored: selected,
      });
    }
  });

  test('the unit step ignores every one of them, so no e2e file runs twice', () => {
    const unit = testStepCommand('unit');
    for (const glob of E2E_PATH_GLOBS) expect(unit).toContain(`--path-ignore-patterns=${glob}`);
  });
});

describe('unit · an app seed its entity refuses reds the unit step, with the inner code', () => {
  test('the seed run is beside the suite, and its finding is the top-level one', async () => {
    const app = await mkdtemp(join(tmpdir(), 'x-verify-seeds-'));
    try {
      await Bun.write(join(app, 'app.config.ts'), 'export {};\n');
      await Bun.write(join(app, 'packages/db/seeds/dev.ts'), 'export {};\n');
      await Bun.write(join(app, 'pkg/one.test.ts'), '// unit\n');
      resetTestDiscovery();
      const report = [
        {
          stage: 'run',
          file: 'packages/db/seeds/dev.ts',
          export: 'dev',
          seed: 'dev',
          code: 'X_INVARIANT_VIOLATED',
          cause: 'got the float 19.99',
          fix: '{ minor: 1999, currency: "USD" }',
          message: 'X_INVARIANT_VIOLATED',
        },
      ];
      const outcome = await stepFor('unit').run({
        root: app,
        workers: 1,
        runner: async (command) => ({
          command,
          ok: true,
          code: 0,
          stdout: command.some((arg) => arg.endsWith('verify-seeds-probe.ts'))
            ? `${SEEDS_PROBE_MARKER}${JSON.stringify(report)}`
            : '',
          stderr: '',
          durationMs: 1,
        }),
      });
      expect(outcome.ok).toBe(false);
      // First, ahead of the suite's own findings (this bare app also states no coverage floor).
      expect(outcome.findings[0]?.code).toBe('X_INVARIANT_VIOLATED');
      expect(outcome.findings[0]?.at).toBe('packages/db/seeds/dev.ts');
    } finally {
      await rm(app, { recursive: true, force: true });
      resetTestDiscovery();
    }
  });
});
