// What a RUN means, as against what the gate means. Split from `cmd-verify.test.ts`, which had
// reached the 500-line ceiling: that file is about the step LIST — the contract — and this one is
// about the loop that executes one, including the narrowed run that is deliberately not a gate.

import { describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive, and `join` builds the host-separator path into it.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { PREFLIGHT_STEPS } from './cmd-build';
import { msg } from './messages';
import { exitCodeFor, renderHuman, renderJson } from './output';
import { VERIFY_FLOOR_FILE } from './verify-floor';
import { BESIDE_SERIAL_SUITES, runVerify, SERIAL_SUITES } from './verify-run';
import type { StepOutcome, VerifyContext, VerifyStep } from './verify-step';
import { VERIFY_STEP_NAMES } from './verify-step';
import { resetTestDiscovery, TEST_STEPS } from './verify-tests';

/** The banner a narrowed run carries, from the catalog that renders it — never a second literal. */
const NOT_A_GATE_RUN = msg('cli.verify.notAGateRun', { summary: '' }).trim();

const runner: VerifyContext['runner'] = async () => ({
  command: ['true'],
  code: 0,
  ok: true,
  stdout: '',
  stderr: '',
  durationMs: 0,
});

const ran: string[] = [];

const stub = (name: VerifyStep['name'], ok: boolean): VerifyStep => ({
  name,
  summary: name,
  run: async () => {
    ran.push(name);
    return { ok, findings: ok ? [] : [{ code: 'X_DB_DRIFT', cause: 'c', fix: 'x db gen "f"' }] };
  },
});

const STEPS: readonly VerifyStep[] = [
  stub('typecheck', true),
  stub('lint', true),
  stub('drift', false),
];

interface RunJson {
  readonly failed: readonly string[];
  readonly skipped: readonly string[];
  readonly notAGateRun?: boolean;
  readonly only?: readonly string[];
}

const dataOf = (data: unknown): RunJson => data as RunJson;

/** The three-step fixture the moved block below runs against: one green, one red, one that does
 * not apply — every shape `runVerify` has to count differently. */
const ctx: VerifyContext = { root: '/nowhere', runner };

/**
 * A root whose floor writes why each named step runs no check: strict is the default (32.0.0), so
 * a skip is only a skip once `skip` excuses it — the shape these tests are about.
 */
const excusing = async (
  steps: readonly string[],
  run: (root: string) => Promise<void>,
): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), 'x-verify-excused-'));
  try {
    const skip = Object.fromEntries(
      steps.map((step) => [step, 'nothing to check in this fixture']),
    );
    await Bun.write(join(root, VERIFY_FLOOR_FILE), JSON.stringify({ steps: [], skip }));
    await run(root);
  } finally {
    resetTestDiscovery();
    await rm(root, { recursive: true, force: true });
  }
};

const stubs: readonly VerifyStep[] = [
  { name: 'typecheck', summary: 'tsc', run: async () => ({ ok: true, findings: [] }) },
  {
    name: 'drift',
    summary: 'schema vs migrations',
    run: async () => ({
      ok: false,
      findings: [
        {
          code: 'X_DB_DRIFT',
          cause: 'table "posts" has column "publish_at" not present in any migration',
          fix: 'x db gen "add publish_at"',
        },
      ],
    }),
  },
  {
    name: 'e2e',
    summary: 'playwright',
    applies: async () => false,
    run: async () => ({ ok: false, findings: [] }),
  },
];

describe('unit · x verify --only is an iteration loop, never the gate', () => {
  test('a narrowed run executes that step alone and says so twice', async () => {
    ran.length = 0;
    const result = await runVerify(STEPS, { root: '/nowhere', runner, only: 'lint' });
    expect(ran).toEqual(['lint']);
    expect(result.steps?.map((step) => step.name)).toEqual(['lint']);
    // The human line and the machine payload, because a caller reading only `--json` must not
    // mistake a narrowed run for a green gate. `summary` rides in the JSON body too.
    expect(result.summary.startsWith(NOT_A_GATE_RUN)).toBe(true);
    expect(dataOf(result.data).notAGateRun).toBe(true);
    expect(dataOf(result.data).only).toEqual(['lint']);
  });

  test('it exits with the step own status, both ways', async () => {
    const green = await runVerify(STEPS, { root: '/nowhere', runner, only: 'typecheck' });
    expect([green.ok, exitCodeFor(green)]).toEqual([true, 0]);
    const red = await runVerify(STEPS, { root: '/nowhere', runner, only: 'drift' });
    expect([red.ok, exitCodeFor(red)]).toEqual([false, 1]);
    expect(red.steps?.[0]?.findings?.[0]?.code).toBe('X_DB_DRIFT');
  });

  test('the no-flag run is untouched: every step, and no banner', async () => {
    ran.length = 0;
    const result = await runVerify(STEPS, { root: '/nowhere', runner });
    expect(ran).toEqual(['typecheck', 'lint', 'drift']);
    expect(result.summary).not.toContain(NOT_A_GATE_RUN);
    expect(dataOf(result.data).notAGateRun).toBeUndefined();
    expect(dataOf(result.data).failed).toEqual(['drift']);
  });

  test('a narrowed run writes no floor file — the ratchet is the gate own', async () => {
    const root = await mkdtemp(join(tmpdir(), 'x-verify-only-'));
    try {
      await runVerify(STEPS, { root, runner, only: 'lint' });
      expect(await Bun.file(join(root, VERIFY_FLOOR_FILE)).exists()).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

// The summary is the line CI logs and the one a reader glances at, so it may not count a step
// that did not apply as one that passed. At the framework root `job` and `eval` have no suite of
// their own: "all 17 steps passed" over that is exactly the vacuous green the gate exists to
// prevent, and it is only visible if the summary itself says which steps had nothing to run.
describe("a step outcome's warnings reach the step result", () => {
  test('carried on a pass, absent when the step has none', async () => {
    const steps: readonly VerifyStep[] = [
      {
        name: 'filesize',
        summary: 'size',
        run: async () => ({ ok: true, findings: [], warnings: ['a.ts: 470 lines'] }),
      },
      { name: 'lint', summary: 'lint', run: async () => ({ ok: true, findings: [] }) },
    ];
    const result = await runVerify(steps, { root: '/nowhere', runner });
    expect(result.steps?.map((step) => step.warnings)).toEqual([['a.ts: 470 lines'], undefined]);
    expect(result.ok).toBe(true);
    expect(result.summary).toMatch(/^all 2 steps passed in \d+ms — with 1 warning\(s\): filesize$/);
  });

  // "all steps passed" over them read as nothing to see: the one line everybody reads says so.
  test('a green summary counts what its steps still said, and names them', async () => {
    const said = (name: 'lint' | 'eval', outcome: Partial<StepOutcome>): VerifyStep => ({
      name,
      summary: name,
      run: async () => ({ ok: true, findings: [], ...outcome }),
    });
    const finding = { code: 'X_ROUTE_EXPOSED', cause: 'c', fix: 'f' };
    const both = [
      said('lint', { findings: [finding] }),
      said('eval', { warnings: ['one', 'two'] }),
    ];
    const green = await runVerify(both, { root: '/nowhere', runner });
    expect(green.ok).toBe(true);
    expect(green.summary).toContain('steps passed');
    expect(green.summary).toContain('— with 1 finding(s), 2 warning(s): lint, eval');
    // A red line claims nothing passed: its own findings are below it.
    const red = [
      said('lint', { ok: false, findings: [finding] }),
      said('eval', { warnings: ['a'] }),
    ];
    expect((await runVerify(red, { root: '/nowhere', runner })).summary).toBe(
      '1 of 2 steps failed',
    );
  });

  test('a run of no step checked nothing, and never says that all of them passed', async () => {
    const none = await runVerify([], { root: '/nowhere', runner });
    expect(none.summary).toBe('no step ran, so nothing was checked');
    expect(none.ok).toBe(true);
  });
});

describe('skips are counted apart from passes, and named', () => {
  const green: readonly VerifyStep[] = [
    { name: 'typecheck', summary: 'tsc', run: async () => ({ ok: true, findings: [] }) },
    { name: 'lint', summary: 'biome', run: async () => ({ ok: true, findings: [] }) },
  ];
  const inapplicable = (name: 'job' | 'eval'): VerifyStep => ({
    name,
    summary: 'no suite here',
    applies: async () => false,
    run: async () => ({ ok: false, findings: [] }),
  });

  test('nothing skipped: the line still claims every step, and says nothing about skips', async () => {
    const result = await runVerify(green, ctx);
    expect(result.summary).toContain('all 2 steps passed');
    expect(result.summary).not.toContain('skipped');
    expect(result.data).toMatchObject({ skipped: [] });
  });

  test('a green run with a skip reports the smaller pass count and names the step', async () => {
    await excusing(['job'], async (root) => {
      const result = await runVerify([...green, inapplicable('job')], { ...ctx, root });
      expect(result.ok).toBe(true);
      expect(result.summary).toContain('2 of 3 steps passed');
      expect(result.summary).toContain('1 skipped: job');
      expect(result.data).toMatchObject({ skipped: ['job'] });
    });
  });

  test('every skipped step is named, in step order', async () => {
    await excusing(['job', 'eval'], async (root) => {
      const steps = [...green, inapplicable('job'), inapplicable('eval')];
      const result = await runVerify(steps, { ...ctx, root });
      expect(result.summary).toContain('2 of 4 steps passed');
      expect(result.summary).toContain('2 skipped: job, eval');
      expect(result.data).toMatchObject({ skipped: ['job', 'eval'] });
    });
  });

  // A red gate hides skips just as well as a green one: the reader fixes the failure, sees
  // green, and never learns two suites were never there.
  test('a red run carries the skips too', async () => {
    await excusing(['e2e'], async (root) => {
      const result = await runVerify(stubs, { ...ctx, root });
      expect(result.summary).toContain('1 of 3 steps failed');
      expect(result.summary).toContain('1 skipped: e2e');
      expect(result.data).toMatchObject({ failed: ['drift'], skipped: ['e2e'] });
    });
  });

  // Strict by default (32.0.0): with no floor to excuse it, a step that does not apply is red.
  test('no floor: an inapplicable step is red, never a silent skip', async () => {
    const result = await runVerify([...green, inapplicable('job')], ctx);
    expect(result.ok).toBe(false);
    expect(result.data).toMatchObject({ failed: ['job'], skipped: [] });
  });
});

// Issue #434: `x verify`'s `e2e` step printed `✓ e2e 46ms` and `"skipped": false` over a suite
// whose only test skipped itself, because `bun test` exits 0 on a skip and the exit code was the
// only thing the step's `ok` was read from. A gate that cannot tell a lane that ran from a lane
// that did not is the one failure the step table exists to prevent, and it is the SAME question
// the floor already answers one layer up (`X_VERIFY_SUITE_VANISHED`): the counts, not the code.
describe('a suite that executed nothing is a skip, never a pass', () => {
  // Bun's own summary for the scaffold's one e2e test on a box with no browser driver, verbatim.
  // The reason lives in the test's NAME, which bun does not print — so the counts are the only
  // channel, and this is exactly the output the gate had to read to be wrong about it.
  const ALL_SKIPPED = ' 0 pass\n 1 skip\n 0 fail\nRan 1 test across 1 file. [46.00ms]';
  const ONE_RAN = ' 1 pass\n 0 skip\n 0 fail\nRan 1 test across 1 file. [46.00ms]';

  const suite =
    (stdout: string): VerifyContext['runner'] =>
    async (command) => ({
      command,
      code: 0,
      ok: true,
      stdout,
      stderr: '',
      durationMs: 46,
    });

  /** The real `e2e` step, over a root holding the file the scaffold writes for a new route. */
  const e2eOver = async (stdout: string, root: string) => {
    await Bun.write(join(root, 'apps/web/app/posts/page.e2e.test.ts'), '// e2e\n');
    resetTestDiscovery();
    const step = TEST_STEPS.find((candidate) => candidate.name === 'e2e');
    if (step === undefined) return expect.unreachable('the e2e step is registered');
    return runVerify([...STEPS.slice(0, 2), step], { root, runner: suite(stdout) });
  };

  const inTempRoot = (run: (root: string) => Promise<void>): Promise<void> =>
    excusing(['e2e'], run);

  test('the step reports itself skipped, the way roadmap does', async () => {
    await inTempRoot(async (root) => {
      const result = await e2eOver(ALL_SKIPPED, root);
      const e2e = result.steps?.find((step) => step.name === 'e2e');
      expect(e2e?.skipped).toBe(true);
      expect(dataOf(result.data).skipped).toEqual(['e2e']);
    });
  });

  // Both renderers, because `--json` is what CI reads and the check mark is what a human reads,
  // and the defect was visible in each.
  test('neither renderer claims it passed', async () => {
    await inTempRoot(async (root) => {
      const result = await e2eOver(ALL_SKIPPED, root);
      expect(result.summary).toContain('1 skipped: e2e');
      expect(renderHuman(result)).toContain('- e2e');
      expect(renderHuman(result)).not.toContain('✓ e2e');
      const payload = JSON.parse(renderJson(result)) as {
        readonly steps: readonly { readonly name: string; readonly skipped: boolean }[];
      };
      expect(payload.steps.find((step) => step.name === 'e2e')).toMatchObject({
        skipped: true,
        ok: true,
        tests: { ran: 0, skipped: 1 },
      });
    });
  });

  // The other side of the enumeration: this may not turn a suite that ran into a skip.
  test('one test that actually ran keeps the step a pass', async () => {
    await inTempRoot(async (root) => {
      const result = await e2eOver(ONE_RAN, root);
      expect(result.steps?.find((step) => step.name === 'e2e')?.skipped).not.toBe(true);
      expect(dataOf(result.data).skipped).toEqual([]);
      expect(result.ok).toBe(true);
    });
  });
});

// The dev MCP host's `verify` tool calls `runVerify` again and again in one process: a test file
// written between two calls must be seen by the second, not hidden behind the first's file list.
describe('runVerify · test discovery is per run', () => {
  const onePass: VerifyContext['runner'] = async (command) => ({
    command,
    code: 0,
    ok: true,
    stdout: ' 1 pass\n 0 skip\n 0 fail\nRan 1 test across 1 file. [46.00ms]',
    stderr: '',
    durationMs: 46,
  });

  test('a suite added after one run applies on the next', async () => {
    await excusing(['e2e'], async (root) => {
      const step = TEST_STEPS.find((candidate) => candidate.name === 'e2e');
      if (step === undefined) return expect.unreachable('the e2e step is registered');
      const before = await runVerify([step], { root, runner: onePass });
      expect(before.steps?.find((one) => one.name === 'e2e')?.skipped).toBe(true);
      await Bun.write(join(root, 'apps/web/app/posts/page.e2e.test.ts'), '// e2e\n');
      const after = await runVerify([step], { root, runner: onePass });
      expect(after.steps?.find((one) => one.name === 'e2e')?.skipped).not.toBe(true);
    });
  });
});

/**
 * Three subsets of the step list were typed `string`, so a renamed or deleted step left a stale
 * name that compiled and simply never matched. They are `VerifyStepName` now: the stale name is
 * `TS2322` where it is written, and the pins below stop compiling if one widens back to `string`.
 */
describe('every step-name subset is drawn from VERIFY_STEP_NAMES', () => {
  test('each member is a step the gate has', () => {
    const subsets = [...PREFLIGHT_STEPS, ...BESIDE_SERIAL_SUITES, ...SERIAL_SUITES];
    expect(subsets.filter((name) => !VERIFY_STEP_NAMES.includes(name))).toEqual([]);
  });

  test('a free string is not a member, by type', () => {
    const pins = (): readonly unknown[] => [
      // @ts-expect-error a preflight step is a VerifyStepName, never a free string
      PREFLIGHT_STEPS.includes('not-a-step'),
      // @ts-expect-error a step beside the serial suites is a VerifyStepName
      BESIDE_SERIAL_SUITES.has('not-a-step'),
      // @ts-expect-error a serial suite is a VerifyStepName
      SERIAL_SUITES.includes('not-a-step'),
    ];
    expect(typeof pins).toBe('function');
  });
});
