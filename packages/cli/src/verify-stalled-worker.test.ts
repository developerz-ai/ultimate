// The timeout finding against a real `bun test --parallel`: the file a worker held when the gate
// stopped it is named, in every reporter mode — and a worker that crashed on its own before the
// stop is not mistaken for one the gate stopped.

import { describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive; the fixture suite is real files in a real root.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { exec } from './exec';
import { guardStep } from './verify-deadline';
import type { StepTimeoutMeta } from './verify-stalled';
import { failedBeforeDeadline, stalledOutput, stepTimeoutFinding } from './verify-stalled';

/**
 * The real thing: a real `bun test --parallel=2`, one file that passes a test and then spins
 * synchronously — bun's own per-test timeout never fires, and the file already has a header. No
 * wall-clock deadline decides anything: the guard is expired only once the stuck test has SAID it
 * is running, however long a starved runner takes to get there.
 */
describe('against a real bun test', () => {
  const REPORTERS: readonly (readonly [string, Record<string, string | undefined>])[] = [
    [
      'plain',
      { CLAUDECODE: undefined, AGENT: undefined, REPL_ID: undefined, GITHUB_ACTIONS: undefined },
    ],
    [
      'GitHub Actions',
      {
        CLAUDECODE: undefined,
        AGENT: undefined,
        REPL_ID: undefined,
        CI: 'true',
        GITHUB_ACTIONS: 'true',
      },
    ],
    ['failures-only', { CLAUDECODE: '1', GITHUB_ACTIONS: undefined }],
  ];

  for (const [reporter, env] of REPORTERS) {
    test(`${reporter} reporter: the stuck file is named`, async () => {
      const root = await mkdtemp(join(tmpdir(), 'ultimate-verify-stuck-'));
      const guard = guardStep(exec, `stuck@${crypto.randomUUID()}`, {}, { deadlineJUnit: true });
      let expired = false;
      try {
        const passing =
          "import { expect, test } from 'bun:test';\ntest('ok', () => expect(1).toBe(1));\n";
        await Bun.write(join(root, 'a.test.ts'), passing);
        await Bun.write(join(root, 'd.test.ts'), passing);
        const markers = ['b', 'c'].map((name) => join(root, `${name}-spinning`));
        for (const [index, marker] of markers.entries()) {
          await Bun.write(
            join(root, `${index === 0 ? 'b' : 'c'}.test.ts`),
            `${passing}\nimport { writeFileSync } from 'node:fs';\n` +
              `test('spins after a pass', () => { writeFileSync(${JSON.stringify(marker)}, ''); for (;;) {} });\n`,
          );
        }
        // Once both workers are spinning, the worker that held a has already taken new work.
        const files = ['a.test.ts', 'b.test.ts', 'c.test.ts', 'd.test.ts'];
        const running = guard.runner(['bun', 'test', '--parallel=2', ...files], { cwd: root, env });
        const ready = async (): Promise<boolean> =>
          (await Promise.all(markers.map((marker) => Bun.file(marker).exists()))).every(Boolean);
        for (let i = 0; i < 2_400 && !(await ready()); i += 1)
          // real-clock: a `bun test` worker, another process, writes the marker on its own time
          await Bun.sleep(25);
        expect(await ready()).toBe(true);
        expired = true;
        const expiry = await guard.expire('deadline');
        const finding = stepTimeoutFinding(
          'unit',
          { ms: 480_000, declaredMs: 480_000 },
          { ...expiry, selectedFiles: files, root },
          'bun run verify',
        );
        await running;
        const [run] = (finding.meta as StepTimeoutMeta).inFlight;
        expect([...(run?.interrupted ?? [])].sort()).toEqual(['b.test.ts', 'c.test.ts']);
        expect(finding.meta?.['fileOutcomes']).toEqual([
          { path: 'a.test.ts', status: 'finished', verdict: 'passed' },
          { path: 'b.test.ts', status: 'interrupted' },
          { path: 'c.test.ts', status: 'interrupted' },
          { path: 'd.test.ts', status: 'never_started' },
        ]);
        expect(finding.cause).toContain(
          '1 of 4 files had finished: 1 passed, 0 failed, 0 skipped; 2 interrupted; 1 never started',
        );
        expect(finding.fix).toStartWith(
          'bun test ./b.test.ts ./c.test.ts ./d.test.ts   # no verdict',
        );
        expect(failedBeforeDeadline('unit', expiry, 'x verify')).toBeUndefined();
        expect(run).toMatchObject({ command: 'bun test --parallel=2', files: 4, workers: 2 });
      } finally {
        if (!expired) await guard.expire();
        await rm(root, { recursive: true, force: true });
      }
    }, 90_000);
  }
});

/**
 * A worker SIGKILLed before the deadline (here by its own test; in CI, the OOM killer) prints the
 * very line a gate stop does. Only a line printed after the guard's kill, for a worker it found
 * alive under this run, is the gate's: the earlier crash keeps bun's own words and is neither
 * interrupted nor a hang lead. The guard expires only once the coordinator has printed that
 * earlier crash, so a slow machine cannot reorder the two.
 */
test.each([false, true])(
  'pre-deadline worker crash stays independent, JUnit=%s',
  async (junit) => {
    const root = await mkdtemp(join(tmpdir(), 'ultimate-verify-oom-'));
    const guard = guardStep(exec, `oom@${crypto.randomUUID()}`, {}, { deadlineJUnit: junit });
    let expired = false;
    try {
      const marker = join(root, 'spinning');
      await Bun.write(
        join(root, 'oom.test.ts'),
        [
          "import { test } from 'bun:test';",
          "test('is killed', () => process.kill(process.pid, 'SIGKILL'));",
          '',
        ].join('\n'),
      );
      await Bun.write(
        join(root, 'stuck.test.ts'),
        [
          "import { writeFileSync } from 'node:fs';",
          "import { test } from 'bun:test';",
          "test('spins', () => {",
          `  writeFileSync(${JSON.stringify(marker)}, '');`,
          '  for (;;) {}',
          '});',
          '',
        ].join('\n'),
      );
      const files = ['oom.test.ts', 'stuck.test.ts'];
      const env = { CLAUDECODE: undefined, AGENT: undefined, REPL_ID: undefined };
      let seen = '';
      const running = guard.runner(['bun', 'test', '--parallel=2', ...files], {
        cwd: root,
        env,
        onOutput: (_stream, text) => {
          seen += text;
        },
      });
      const ready = async (): Promise<boolean> =>
        seen.includes('✗ oom.test.ts (worker crashed: SIGKILL)') &&
        (await Bun.file(marker).exists());
      for (let i = 0; i < 2_400 && !(await ready()); i += 1)
        // real-clock: a `bun test` worker, another process, crashes and spins on its own time
        await Bun.sleep(25);
      expect(await ready()).toBe(true);
      expired = true;
      const stopped = await guard.expire(junit ? 'deadline' : undefined);
      const expiry = { ...stopped, selectedFiles: files, root };
      await running;
      const finding = stepTimeoutFinding('unit', { ms: 1, declaredMs: 1 }, expiry, 'x verify');
      const [run] = (finding.meta as StepTimeoutMeta).inFlight;
      expect(run).toMatchObject({ stuck: [], interrupted: ['stuck.test.ts'] });
      expect(finding.cause).not.toContain('oom.test.ts');
      // The complete inventory alone cannot justify a narrow rerun after an independent crash.
      expect(finding.fix).toStartWith('x verify --only unit --json   # reproduce it alone;');
      const output = stalledOutput(expiry) ?? '';
      expect(output).toContain('✗ oom.test.ts (worker crashed: SIGKILL)');
      if (!junit) expect(output).toContain('interrupted worker (SIGKILL): stuck.test.ts');
      expect(failedBeforeDeadline('unit', expiry, 'x verify')).toBeUndefined();
      expect(finding.meta?.['fileOutcomes']).toEqual([
        { path: 'oom.test.ts', status: 'unknown' },
        { path: 'stuck.test.ts', status: 'interrupted' },
      ]);
    } finally {
      // A readiness that never came still leaves no spinning worker behind.
      if (!expired) await guard.expire();
      await rm(root, { recursive: true, force: true });
    }
  },
  90_000,
);
