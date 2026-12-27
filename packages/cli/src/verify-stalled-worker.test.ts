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
import { stalledOutput, stepTimeoutFinding } from './verify-stalled';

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
      const guard = guardStep(exec, `stuck@${crypto.randomUUID()}`, {});
      let expired = false;
      try {
        const passing =
          "import { expect, test } from 'bun:test';\ntest('ok', () => expect(1).toBe(1));\n";
        for (const name of ['a', 'b', 'c']) await Bun.write(join(root, `${name}.test.ts`), passing);
        const marker = join(root, 'spinning');
        await Bun.write(
          join(root, 'stuck.test.ts'),
          [
            "import { writeFileSync } from 'node:fs';",
            "import { expect, test } from 'bun:test';",
            "test('passes first', () => expect(1).toBe(1));",
            "test('then spins', () => {",
            `  writeFileSync(${JSON.stringify(marker)}, '');`,
            '  for (;;) {}',
            '});',
            '',
          ].join('\n'),
        );
        const files = ['a.test.ts', 'b.test.ts', 'c.test.ts', 'stuck.test.ts'];
        const running = guard.runner(['bun', 'test', '--parallel=2', ...files], { cwd: root, env });
        for (let i = 0; i < 2_400 && !(await Bun.file(marker).exists()); i += 1)
          // real-clock: a `bun test` worker, another process, writes the marker on its own time
          await Bun.sleep(25);
        expect(await Bun.file(marker).exists()).toBe(true);
        expired = true;
        const finding = stepTimeoutFinding(
          'unit',
          { ms: 480_000, declaredMs: 480_000 },
          await guard.expire(),
          'bun run verify',
        );
        await running;
        // The other worker may truthfully still hold a quick file at that instant, so the contract
        // is: the stuck file is named, and nothing is named that a worker could not have held.
        const [run] = (finding.meta as StepTimeoutMeta).inFlight;
        expect(run?.interrupted).toContain('stuck.test.ts');
        expect(run?.interrupted?.length).toBeLessThanOrEqual(2);
        expect(files).toEqual(expect.arrayContaining([...(run?.interrupted ?? [])]));
        expect(finding.cause).toContain('still running when it was stopped: ');
        expect(finding.fix).toMatch(/^bun test (\S+ )?\.\/stuck\.test\.ts( \S+)? {3}# /);
        expect(run).toMatchObject({ command: 'bun test --parallel=2', files: 4, workers: 2 });
        // The worker that held the file, killed first so the coordinator could say which it was.
        expect(JSON.stringify(finding.meta?.['killed'])).toContain('--test-worker');
      } finally {
        // A readiness that never came still leaves no spinning worker behind.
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
test('a worker killed before the deadline is the run’s own crash, not the gate’s stop', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ultimate-verify-oom-'));
  const guard = guardStep(exec, `oom@${crypto.randomUUID()}`, {});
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
      seen.includes('✗ oom.test.ts (worker crashed: SIGKILL)') && (await Bun.file(marker).exists());
    for (let i = 0; i < 2_400 && !(await ready()); i += 1)
      // real-clock: a `bun test` worker, another process, crashes and spins on its own time
      await Bun.sleep(25);
    expect(await ready()).toBe(true);
    expired = true;
    const expiry = await guard.expire();
    await running;
    const finding = stepTimeoutFinding('unit', { ms: 1, declaredMs: 1 }, expiry, 'x verify');
    const [run] = (finding.meta as StepTimeoutMeta).inFlight;
    expect(run).toMatchObject({ stuck: [], interrupted: ['stuck.test.ts'] });
    expect(finding.cause).not.toContain('oom.test.ts');
    expect(finding.fix).toStartWith('bun test ./stuck.test.ts   # ');
    const output = stalledOutput(expiry) ?? '';
    expect(output).toContain('✗ oom.test.ts (worker crashed: SIGKILL)');
    expect(output).toContain('interrupted worker (SIGKILL): stuck.test.ts');
  } finally {
    // A readiness that never came still leaves no spinning worker behind.
    if (!expired) await guard.expire();
    await rm(root, { recursive: true, force: true });
  }
}, 90_000);
